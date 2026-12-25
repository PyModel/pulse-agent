#!/usr/bin/env python3
"""autonomous-pr gate: deterministic verdicts for the PR pipeline.

  gate.py decide --input FILE [--require-land] [--verify-pr N [--repo DIR]]
      signals + classifier answers + approvals -> verdict JSON (0_HUMAN, 1_HUMAN, 2_HUMAN);
      --verify-pr blocks on a head, draft state or approval that GitHub does not confirm
  gate.py health [--since WHEN] [--until WHEN] [--repo DIR] [--branch NAME | --ref REV]
                 [--outcomes FILE] [--max-per-1000 N] [--min-merges N]
      revert rate + open outcomes -> tripwire JSON
  gate.py policy-chain [--root DIR] [--ref REV] [-z] [PATH ...]
      POLICY.md files that apply to each path, nearest first (paths from argv or stdin;
      -z reads NUL-separated stdin, as git diff --name-only -z prints it);
      --ref reads them from a revision such as origin/main instead of the working tree
  gate.py setup [--repo DIR] [--ref REV] [--since WHEN] [--require-ready]
      what a repo still needs before any change can land without a human

Exit codes: 0 result printed; 1 --require-land or --require-ready and the answer is no;
2 invalid input or arguments; 3 a fault in this script (never a reason to land).
The script composes answers it is given. It never reads a diff and never judges a change.
Anything missing, unknown, pending or observed on another SHA counts against landing.
"""
import argparse
import json
import os
import re
import subprocess
import sys

SHA_RE = re.compile(r'^[0-9a-f]{40}$')
REVERTS_RE = re.compile(r'This reverts commit [0-9a-f]{7,40}')
SIGNAL_STATES = ('pass', 'fail', 'pending', 'not_run')
BASE_SIGNALS = ('tests', 'review', 'security', 'scope')
REVIEW_SIGNALS = ('review', 'second_review')
NEVER_WAIVED = ('tests', 'scope')
REQUIRED_FLOORS = ('billing', 'user_data', 'auth', 'credentials', 'security', 'compliance', 'policy')
REQUIRED_CLASSIFIERS = ('risk', 'architecture', 'decisions')
DEFAULT_SHORT_SEAT_SIGNALS = ('second_review',)
OUTCOME_KINDS = ('incident', 'user_issue', 'revert', 'fix_forward', 'landing_check_fail', 'blocked_slice')
OUTCOME_STATUSES = ('open', 'closed')
POLICY_FILE = 'POLICY.md'
DEFAULT_LEDGER = 'policy/outcomes.jsonl'
GIT_TIMEOUT_SECONDS = 120
PLACEHOLDER_RE = re.compile(r'^(<[^>]*>|none|none yet|n/a|tbd|todo|-)?$', re.IGNORECASE)


class InputError(Exception):
    """The input cannot be judged. Carries every problem found, not only the first."""

    def __init__(self, problems):
        super().__init__('; '.join(problems))
        self.problems = list(problems)


def _is_str_list(value, allow_empty=True):
    if not isinstance(value, list) or not all(isinstance(v, str) and v for v in value):
        return False
    return allow_empty or bool(value)


def _check_floors(floors, problems):
    if not isinstance(floors, list):
        problems.append('floors: must be a list')
        return
    seen = set()
    for i, floor in enumerate(floors):
        if not isinstance(floor, dict):
            problems.append(f'floors[{i}]: must be an object')
            continue
        kind = floor.get('kind')
        if not isinstance(kind, str) or not kind:
            problems.append(f'floors[{i}].kind: must be a non-empty string')
            continue
        if kind in seen:
            problems.append(f'floors: kind {kind} answered twice')
        seen.add(kind)
        if floor.get('class') not in (1, 2) or isinstance(floor.get('class'), bool):
            problems.append(f'floors[{kind}].class: must be 1 or 2')
        if not isinstance(floor.get('hit'), bool):
            problems.append(f'floors[{kind}].hit: must be true or false')
    for kind in REQUIRED_FLOORS:
        if kind not in seen:
            problems.append(f'floors: built-in kind {kind} has no answer')


def _check_classifiers(classifiers, problems):
    if not isinstance(classifiers, dict):
        problems.append('classifiers: must be an object')
        return
    for name in REQUIRED_CLASSIFIERS:
        if name not in classifiers:
            problems.append(f'classifiers: {name} has no answer')
    for name, answer in classifiers.items():
        if not isinstance(answer, dict) or not isinstance(answer.get('needs_human'), bool):
            problems.append(f'classifiers[{name}].needs_human: must be true or false')
            continue
        humans = answer.get('humans', 1)
        if humans not in (1, 2) or isinstance(humans, bool):
            problems.append(f'classifiers[{name}].humans: must be 1 or 2')


def _check_signals(signals, problems):
    if not isinstance(signals, dict):
        problems.append('signals: must be an object')
        return
    for name, signal in signals.items():
        if not isinstance(signal, dict):
            problems.append(f'signals[{name}]: must be an object')
            continue
        if signal.get('state') not in SIGNAL_STATES:
            problems.append(f'signals[{name}].state: must be one of {", ".join(SIGNAL_STATES)}')
        sha = signal.get('sha')
        if signal.get('state') == 'pass' and not (isinstance(sha, str) and SHA_RE.match(sha)):
            problems.append(f'signals[{name}].sha: a pass must name the 40-hex SHA it ran on')
        must_fix = signal.get('open_must_fix')
        if must_fix is not None and (isinstance(must_fix, bool) or not isinstance(must_fix, int) or must_fix < 0):
            problems.append(f'signals[{name}].open_must_fix: must be a count')


def _check_approvals(approvals, problems):
    if not isinstance(approvals, list):
        problems.append('approvals: must be a list')
        return
    for i, approval in enumerate(approvals):
        if not isinstance(approval, dict):
            problems.append(f'approvals[{i}]: must be an object')
            continue
        if not isinstance(approval.get('human'), str) or not approval.get('human'):
            problems.append(f'approvals[{i}].human: must be a non-empty string')
        sha = approval.get('sha')
        if not (isinstance(sha, str) and SHA_RE.match(sha)):
            problems.append(f'approvals[{i}].sha: must be the 40-hex SHA the approval was given on')
        if 'carry' in approval and not isinstance(approval['carry'], dict):
            problems.append(f'approvals[{i}].carry: must be an object')


def _check_break_glass(data, problems):
    glass = data.get('break_glass')
    if glass is None:
        return
    if not isinstance(glass, dict) or not isinstance(glass.get('active'), bool):
        problems.append('break_glass.active: must be true or false')
        return
    if not glass['active']:
        return
    humans = data.get('humans') if _is_str_list(data.get('humans')) else []
    if glass.get('declared_by') not in humans:
        problems.append('break_glass.declared_by: must be a human listed in humans')
    if not _is_str_list(glass.get('waive', [])):
        problems.append('break_glass.waive: must be a list of signal names')
    if not _is_str_list(data.get('waivable_signals', [])):
        problems.append('waivable_signals: must be a list of signal names')


def validate(data):
    """Return every reason this input cannot be judged."""
    if not isinstance(data, dict):
        return ['input: must be a JSON object']
    problems = []
    head = data.get('head_sha')
    if not (isinstance(head, str) and SHA_RE.match(head)):
        problems.append('head_sha: must be a 40-hex commit SHA')
    for flag in ('draft', 'tripwire'):
        if not isinstance(data.get(flag), bool):
            problems.append(f'{flag}: must be true or false')
    humans = data.get('humans')
    if not _is_str_list(humans, allow_empty=False) or len({h.lstrip('@').lower() for h in humans}) != len(humans):
        problems.append('humans: must list at least one distinct human')
    if not _is_str_list(data.get('policy_files')):
        problems.append('policy_files: must be a list of paths (empty when no POLICY.md applies)')
    if not _is_str_list(data.get('extra_signals', [])):
        problems.append('extra_signals: must be a list of signal names')
    if 'short_seat_signals' in data and not _is_str_list(data['short_seat_signals'], allow_empty=False):
        problems.append('short_seat_signals: must name at least one signal')
    elif 'short_seat_signals' in data and _is_str_list(data.get('extra_signals', [])):
        always = list(BASE_SIGNALS) + [s for s in data.get('extra_signals', []) if s not in BASE_SIGNALS]
        if not set(data['short_seat_signals']) - set(always):
            problems.append(f'short_seat_signals: must name a signal beyond {", ".join(always)}')
    _check_floors(data.get('floors'), problems)
    _check_classifiers(data.get('classifiers'), problems)
    _check_signals(data.get('signals'), problems)
    _check_approvals(data.get('approvals'), problems)
    _check_break_glass(data, problems)
    return problems


def _change_class(data):
    """Humans the change asks for, with the reason for each raise."""
    cls, reasons = 0, []
    for floor in data['floors']:
        if floor['hit']:
            cls = max(cls, floor['class'])
            why = f": {floor['why']}" if floor.get('why') else ''
            reasons.append(f"floor {floor['kind']} asks for {floor['class']}{why}")
    for name in sorted(data['classifiers']):
        answer = data['classifiers'][name]
        if answer['needs_human']:
            want = answer.get('humans', 1)
            cls = max(cls, want)
            why = f": {answer['why']}" if answer.get('why') else ''
            reasons.append(f'classifier {name} asks for {want}{why}')
    if data['tripwire']:
        cls = max(cls, 1)
        reasons.append('tripwire is set: zero-human landing is paused')
    if not data['policy_files']:
        cls = max(cls, 1)
        reasons.append('no POLICY.md applies: the owner seat is required')
    if (data.get('break_glass') or {}).get('active'):
        cls = max(cls, 1)
        reasons.append(f"break glass declared by {data['break_glass']['declared_by']}")
    return cls, reasons


def _approval_holds(approval, head, cls):
    """True when one approval counts at head for a change of class cls."""
    if approval['sha'] == head:
        return True
    carry = approval.get('carry') or {}
    return (
        carry.get('within_comments') is True
        and carry.get('adds_scope') is False
        and carry.get('adds_risk') is False
        and isinstance(approval.get('class_at_approval'), int)
        and not isinstance(approval.get('class_at_approval'), bool)
        and approval['class_at_approval'] >= cls
    )


def _count_humans(data, cls):
    """Listed humans whose approval holds at the head SHA, and those who must approve again."""
    head, listed = data['head_sha'], set(data['humans'])
    counted, stale = [], []
    for approval in data['approvals']:
        who = approval['human']
        if who not in listed or who in counted:
            continue
        if _approval_holds(approval, head, cls):
            counted.append(who)
            if who in stale:
                stale.remove(who)
        elif who not in stale:
            stale.append(who)
    return counted, stale


def _signal_blocker(name, signal, head):
    if signal is None:
        return f'signal {name}: not_run'
    if signal['state'] != 'pass':
        return f"signal {name}: {signal['state']}"
    if signal['sha'] != head:
        return f"signal {name}: stale, ran on {signal['sha'][:12]}"
    must_fix = signal.get('open_must_fix')
    if name in REVIEW_SIGNALS and must_fix is None:
        return f'signal {name}: open_must_fix count missing'
    if must_fix:
        return f'signal {name}: {must_fix} must-fix finding(s) open'
    return None


def _inline_reads(data):
    """The reads the operator did itself, where no fresh-context agent could be started."""
    marked = [f'signal {name}' for name, signal in data['signals'].items() if signal.get('source') == 'inline']
    marked += [f'classifier {name}' for name, answer in data['classifiers'].items()
               if answer.get('source') == 'inline']
    return sorted(marked)


def decide(data):
    """Compose the verdict. Raises InputError when the input cannot be judged."""
    problems = validate(data)
    if problems:
        raise InputError(problems)
    head = data['head_sha']
    cls, reasons = _change_class(data)
    available = len(data['humans'])
    required = min(cls, available)
    short = cls - required
    needed = list(BASE_SIGNALS)
    needed += [s for s in data.get('extra_signals', []) if s not in needed]
    if short:
        short_signals = data.get('short_seat_signals', list(DEFAULT_SHORT_SEAT_SIGNALS))
        needed += [s for s in short_signals if s not in needed]
        reasons.append(f'{short} seat(s) short of class {cls}: {", ".join(short_signals)} required instead')

    blocked, waived = [], []
    glass = data.get('break_glass') or {}
    if glass.get('active'):
        waivable = set(data.get('waivable_signals', [])) - set(NEVER_WAIVED)
        for name in glass.get('waive', []):
            if name in waivable and name in needed:
                waived.append(name)
            else:
                blocked.append(f'break glass cannot waive {name}')
    if data['draft']:
        blocked.append('draft: mark the PR ready first')
    for name in needed:
        if name in waived:
            continue
        blocker = _signal_blocker(name, data['signals'].get(name), head)
        if blocker:
            blocked.append(blocker)
    counted, stale = _count_humans(data, cls)
    if len(counted) < required:
        blocked.append(f'humans: {len(counted)} of {required} seat(s) filled')
    if glass.get('active') and glass['declared_by'] not in counted:
        blocked.append(f"break glass: {glass['declared_by']} has no approval that holds at this head")
    return {
        'pr': data.get('pr'),
        'head_sha': head,
        'verdict': f'{cls}_HUMAN',
        'class': cls,
        'humans_required': required,
        'humans_available': available,
        'seats_short': short,
        'humans_counted': counted,
        'reapproval_needed': stale if len(counted) < required else [],
        'signals_required': needed,
        'waived': waived,
        'follow_up': [f'run {name} on {head[:12]} after landing' for name in waived],
        'may_land': not blocked,
        'blocked_by': blocked,
        'reasons': reasons,
        'policy_files': data['policy_files'],
        'inline_reads': _inline_reads(data),
    }


def _pr_state(repo, number):
    """The PR as GitHub holds it now: head SHA, draft state and reviews."""
    command = ['gh', 'pr', 'view', str(number), '--json', 'headRefOid,isDraft,reviews']
    try:
        done = subprocess.run(command, cwd=repo, capture_output=True, text=True, timeout=GIT_TIMEOUT_SECONDS)
    except FileNotFoundError as exc:
        raise InputError(['gh: not found on PATH']) from exc
    except subprocess.TimeoutExpired as exc:
        raise InputError([f'gh pr view {number} timed out after {GIT_TIMEOUT_SECONDS} s']) from exc
    if done.returncode != 0:
        raise InputError([f'gh pr view {number} failed: {done.stderr.strip() or done.returncode}'])
    try:
        return json.loads(done.stdout)
    except json.JSONDecodeError as exc:
        raise InputError([f'gh pr view {number}: output is not JSON']) from exc


def verify_pr(data, verdict, state):
    """Block the verdict on whatever GitHub does not confirm: the head, the draft state, each approval.

    An approval marked "via": "session" was given in the operator's session, so GitHub cannot
    show it; it is listed under session_approvals for the reader instead of being checked.
    """
    head = data['head_sha']
    blocked = list(verdict['blocked_by'])
    if state.get('headRefOid') != head:
        blocked.append(f"pr head is {str(state.get('headRefOid'))[:12]}, the input judged {head[:12]}")
    if state.get('isDraft') and not data['draft']:
        blocked.append('draft: GitHub shows the PR as a draft')
    latest = {}
    for review in state.get('reviews') or []:
        if review.get('state') in ('APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'):
            latest[((review.get('author') or {}).get('login') or '').lower()] = review
    session = []
    for who in verdict['humans_counted']:
        mine = [a for a in data['approvals'] if a['human'] == who and _approval_holds(a, head, verdict['class'])]
        if any(a.get('via') == 'session' for a in mine):
            session.append(who)
            continue
        review = latest.get(who.lstrip('@').lower()) or {}
        if review.get('state') != 'APPROVED' or (review.get('commit') or {}).get('oid') not in {a['sha'] for a in mine}:
            blocked.append(f'approval by {who}: GitHub shows no approving review at the SHA the input names')
    return {**verdict, 'may_land': not blocked, 'blocked_by': blocked,
            'verified_pr': True, 'session_approvals': session}


def _run_git(repo, *args):
    """One bounded git call. A missing git or a hung call is reported, never waited out."""
    try:
        return subprocess.run(['git', '-C', repo, *args], capture_output=True, text=True,
                              timeout=GIT_TIMEOUT_SECONDS)
    except FileNotFoundError as exc:
        raise InputError(['git: not found on PATH']) from exc
    except subprocess.TimeoutExpired as exc:
        raise InputError([f"git {' '.join(args[:2])} timed out after {GIT_TIMEOUT_SECONDS} s"]) from exc


def _git(repo, *args):
    done = _run_git(repo, *args)
    if done.returncode != 0:
        raise InputError([f"git {' '.join(args[:2])} failed: {done.stderr.strip() or done.returncode}"])
    return done.stdout


def _is_revert(subject, body):
    """True for a revert; a revert of a revert (a reapply) is not one, and a revert of that is."""
    depth, rest = 0, subject
    while rest.startswith('Revert "'):
        depth, rest = depth + 1, rest[len('Revert "'):]
    if rest.startswith('Reapply "'):
        depth += 2
    if depth:
        return depth % 2 == 1
    return bool(REVERTS_RE.search(body))


def _log(repo, *args):
    out = _git(repo, 'log', '--format=%H%x1f%P%x1f%s%x1f%b%x1e', *args)
    for record in out.split('\x1e'):
        record = record.strip('\n')
        if record:
            sha, parents, subject, body = record.split('\x1f', 3)
            yield sha, parents.split(), subject, body


def landed_changes(repo, branch, since, until=None):
    """First-parent commits on the branch in the window: one row per landed change."""
    if branch.startswith('-'):
        raise InputError([f'branch: {branch!r} is not a branch name'])
    _git(repo, 'rev-parse', '--git-dir')
    if _run_git(repo, 'rev-parse', '--verify', '--quiet', f'{branch}^{{commit}}').returncode != 0:
        raise InputError([f'branch: {branch} does not resolve to a commit in {repo}'])
    window = [f'--since={since}'] + ([f'--until={until}'] if until else [])
    rows = []
    for sha, parents, subject, body in _log(repo, '--first-parent', *window, branch, '--'):
        revert = _is_revert(subject, body)
        if not revert and len(parents) > 1:
            brought_in = _log(repo, f'{parents[0]}..{sha}', '--')
            revert = any(_is_revert(s, b) for _, _, s, b in brought_in)
        rows.append({'sha': sha, 'subject': subject, 'revert': revert})
    return rows


def parse_outcomes(lines, label):
    """Rows of an outcomes ledger (JSON Lines). Every malformed line is reported with its number."""
    rows, problems = [], []
    for number, line in enumerate(lines, 1):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except json.JSONDecodeError as exc:
            problems.append(f'{label}:{number}: not JSON ({exc.msg})')
            continue
        if not isinstance(row, dict) or not isinstance(row.get('id'), str):
            problems.append(f'{label}:{number}: needs a string id')
            continue
        if row.get('kind') not in OUTCOME_KINDS:
            problems.append(f'{label}:{number}: kind must be one of {", ".join(OUTCOME_KINDS)}')
        if row.get('status') not in OUTCOME_STATUSES:
            problems.append(f'{label}:{number}: status must be open or closed')
        if 'class_at_merge' not in row:
            problems.append(f'{label}:{number}: class_at_merge is missing (0, 1, 2 or null)')
        elif row['class_at_merge'] not in (0, 1, 2, None) or isinstance(row['class_at_merge'], bool):
            problems.append(f'{label}:{number}: class_at_merge must be 0, 1, 2 or null')
        rows.append(row)
    if problems:
        raise InputError(problems)
    return rows


def read_outcomes(path):
    """Rows of the outcomes ledger file. A missing file has no rows; health reports it."""
    if not path or not os.path.exists(path):
        return []
    with open(path, encoding='utf-8') as handle:
        return parse_outcomes(handle, path)


def _recorded(sha, rows):
    for row in rows:
        ref = row.get('revert_sha')
        if isinstance(ref, str) and len(ref) >= 7 and sha.startswith(ref):
            return True
    return False


def health(repo, branch, since, until=None, outcomes=None, max_per_1000=None, min_merges=1, ref=None):
    """Revert rate for the window plus the reasons, if any, to pause zero-human landing.

    With ref, the history and the outcomes ledger are both read from that revision, so an
    unmerged ledger edit on the checked-out branch clears nothing. A ledger that is named
    and not found sets the tripwire: a missing record is never read as a clean one.
    """
    if ref:
        branch = ref
    changes = landed_changes(repo, branch, since, until)
    reverts = [c['sha'] for c in changes if c['revert']]
    merged = len(changes)
    per_1000 = round(len(reverts) * 1000 / merged, 1) if merged else None
    if ref:
        ledger_text = _show(repo, ref, outcomes) if outcomes else None
        rows = parse_outcomes(ledger_text.splitlines(), f'{ref}:{outcomes}') if ledger_text is not None else []
        ledger_found = f'{ref}:{outcomes}' if ledger_text is not None else None
    else:
        rows = read_outcomes(outcomes)
        ledger_found = outcomes if outcomes and os.path.exists(outcomes) else None
    reasons = []
    if outcomes and ledger_found is None:
        reasons.append(f"outcomes ledger {f'{ref}:{outcomes}' if ref else outcomes} not found")
    open_zero = [r for r in rows if r['status'] == 'open' and r['class_at_merge'] == 0]
    for row in open_zero:
        reasons.append(f"outcome {row['id']} ({row['kind']}) from a 0_HUMAN landing is open")
    unrecorded = [sha for sha in reverts if not _recorded(sha, rows)]
    for sha in unrecorded:
        reasons.append(f'revert {sha[:12]} has no outcome row')
    rate_breach = None
    if max_per_1000 is not None and merged >= min_merges:
        rate_breach = per_1000 > max_per_1000
        if rate_breach:
            reasons.append(f'{per_1000} reverts per 1,000 over {merged} landed changes exceeds {max_per_1000}')
    return {
        'branch': branch,
        'since': since,
        'until': until,
        'merged': merged,
        'reverts': len(reverts),
        'per_1000': per_1000,
        'revert_shas': reverts,
        'unrecorded_reverts': unrecorded,
        'open_zero_human_outcomes': [r['id'] for r in open_zero],
        'outcomes_file': ledger_found,
        'rate_breach': rate_breach,
        'tripwire': bool(reasons),
        'reasons': reasons,
    }


def _policy_files_at(root, ref):
    """Paths of the POLICY.md files in one revision."""
    if ref.startswith('-'):
        raise InputError([f'ref: {ref!r} is not a revision'])
    out = _git(root, 'ls-tree', '-r', '--name-only', '-z', ref, '--')
    return {name for name in out.split('\0') if os.path.basename(name) == POLICY_FILE}


def policy_chain(root, paths, ref=None):
    """For each path under root, the POLICY.md files above it, nearest first.

    With ref, policy files are read from that revision, so the working tree may sit on any branch.
    """
    root = os.path.realpath(root)
    if not os.path.isdir(root):
        raise InputError([f'root: {root} is not a directory'])
    at_ref = _policy_files_at(root, ref) if ref else None
    chains = {}
    for raw in paths:
        if raw.startswith('"'):
            raise InputError([f'{raw}: quoted by git; list paths with "git -c core.quotepath=off diff '
                              '--no-renames --name-only -z" and pass -z'])
        if at_ref is None:
            full = os.path.realpath(os.path.join(root, raw))
            if os.path.commonpath([root, full]) != root:
                raise InputError([f'{raw}: outside {root}'])
            relative = os.path.relpath(full, root)
            current = relative if os.path.isdir(full) else os.path.dirname(relative)
            current = '' if current == '.' else current
        else:
            relative = os.path.normpath(raw)
            if os.path.isabs(relative) or relative == '..' or relative.startswith('..' + os.sep):
                raise InputError([f'{raw}: outside {root}'])
            current = os.path.dirname(relative)
        chain = []
        while True:
            candidate = os.path.join(current, POLICY_FILE)
            found = candidate in at_ref if at_ref is not None else os.path.isfile(os.path.join(root, candidate))
            if found:
                chain.append(candidate)
            parent = os.path.dirname(current)
            if not current or parent == current:
                break
            current = parent
        chains[raw] = chain
    return {
        'root': root,
        'ref': ref,
        'paths': chains,
        'policy_files': sorted({name for chain in chains.values() for name in chain}),
        'uncovered': sorted(path for path, chain in chains.items() if not chain),
    }


def _show(repo, ref, path):
    """A file's text at a revision, or None when the revision does not hold it."""
    done = _run_git(repo, 'show', f'{ref}:{path}')
    return done.stdout if done.returncode == 0 else None


def _section_lines(policy, section):
    """Lines under one '## Section' heading of a POLICY.md."""
    inside, lines = False, []
    for line in policy.splitlines():
        if line.startswith('## '):
            inside = line[3:].strip().lower() == section
        elif inside:
            lines.append(line.split('<!--')[0].strip())
    return lines


def _named(value):
    """True when a policy value is filled in, not a template placeholder."""
    return value is not None and not PLACEHOLDER_RE.match(value.strip().strip('`').strip())


def _table_cell(policy, section, row):
    """Second cell of the table row called row under a section, or None."""
    for line in _section_lines(policy, section):
        cells = [cell.strip() for cell in line.strip('|').split('|')] if line.startswith('|') else []
        if len(cells) >= 2 and cells[0].strip('`').lower() == row:
            return cells[1]
    return None


def _list_value(policy, section, key):
    """Value of a '- key: value' line under a section, or None."""
    for line in _section_lines(policy, section):
        if line.startswith('-') and ':' in line:
            name, value = line[1:].split(':', 1)
            if name.strip().lower() == key:
                return value.strip()
    return None


def setup(repo, ref='origin/main', since='30 days ago'):
    """What the repo at ref still needs before a change can land with no human."""
    if ref.startswith('-'):
        raise InputError([f'ref: {ref!r} is not a revision'])
    changes = landed_changes(repo, ref, since)
    policy = _show(repo, ref, POLICY_FILE)
    checks = []

    def check(name, ok, detail, fix):
        checks.append({'name': name, 'ok': bool(ok), 'detail': detail, 'fix': '' if ok else fix})

    check('policy', policy is not None,
          f'{POLICY_FILE} is on {ref}' if policy is not None else f'no {POLICY_FILE} at the root of {ref}',
          'run policy mode and land the file with the owner seat')
    text = policy or ''
    owner = _list_value(text, 'humans', 'owner')
    check('humans', _named(owner),
          f'owner is {owner}' if _named(owner) else 'POLICY.md § Humans names no owner',
          'put the owner handle under ## Humans')
    for signal in ('tests', 'security'):
        source = _table_cell(text, 'signals', signal)
        check(signal, _named(source),
              f'{signal} source: {source}' if _named(source) else f'POLICY.md § Signals names no source for {signal}',
              f'name the command or scanner for {signal} under ## Signals; until then it reads not_run')
    ledger = _list_value(text, 'outcomes', 'ledger')
    ledger = ledger.strip('`') if _named(ledger) else DEFAULT_LEDGER
    ledger_text = _show(repo, ref, ledger)
    rows = parse_outcomes(ledger_text.splitlines(), f'{ref}:{ledger}') if ledger_text is not None else []
    check('ledger', ledger_text is not None,
          f'{ledger} is on {ref} with {len(rows)} row(s)' if ledger_text is not None else f'no {ledger} on {ref}',
          'create the outcomes ledger and land it with the policy')
    unrecorded = [c['sha'] for c in changes if c['revert'] and not _recorded(c['sha'], rows)]
    check('reverts', not unrecorded,
          f'every revert since {since} has an outcome row' if not unrecorded
          else f'{len(unrecorded)} revert(s) since {since} with no outcome row: '
               + ', '.join(sha[:12] for sha in unrecorded),
          'add one outcome row per revert, citing it in revert_sha')
    missing = [c['name'] for c in checks if not c['ok']]
    return {'ref': ref, 'since': since, 'ready': not missing, 'missing': missing, 'checks': checks}


def _parser():
    parser = argparse.ArgumentParser(prog='gate.py', description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest='command', required=True)
    dec = sub.add_parser('decide', help='print the gate verdict for one head SHA')
    dec.add_argument('--input', required=True, help='gate input JSON file, or - for stdin')
    dec.add_argument('--require-land', action='store_true', help='exit 1 unless may_land is true')
    dec.add_argument('--verify-pr', type=int, metavar='N',
                     help='read PR N with gh and block on a head, draft state or approval it does not confirm')
    dec.add_argument('--repo', default='.', help='where gh runs for --verify-pr')
    hea = sub.add_parser('health', help='revert rate and tripwire for a window')
    hea.add_argument('--repo', default='.')
    hea.add_argument('--branch', default='main')
    hea.add_argument('--ref', help='read the history and the ledger from this revision, such as origin/main; '
                                   '--outcomes is then a path inside the repo')
    hea.add_argument('--since', default='30 days ago',
                     help='a full timestamp or a relative window; default "30 days ago"')
    hea.add_argument('--until')
    hea.add_argument('--outcomes', help='outcomes ledger (JSON Lines)')
    hea.add_argument('--max-per-1000', type=float)
    hea.add_argument('--min-merges', type=int, default=1,
                     help='judge the rate only at this many landed changes or more')
    cha = sub.add_parser('policy-chain', help='POLICY.md files that apply to each path')
    cha.add_argument('--root', default='.')
    cha.add_argument('--ref', help='read policy files from this revision instead of the working tree')
    cha.add_argument('-z', dest='nul', action='store_true', help='stdin paths are NUL-separated')
    cha.add_argument('paths', nargs='*')
    stp = sub.add_parser('setup', help='what the repo still needs before zero-human landing')
    stp.add_argument('--repo', default='.')
    stp.add_argument('--ref', default='origin/main', help='the default branch as merged')
    stp.add_argument('--since', default='30 days ago',
                     help='how far back every revert needs an outcome row; match the health window')
    stp.add_argument('--require-ready', action='store_true', help='exit 1 unless ready is true')
    return parser


def _load_input(source):
    try:
        if source == '-':
            return json.loads(sys.stdin.read())
        with open(source, encoding='utf-8') as handle:
            return json.loads(handle.read())
    except OSError as exc:
        raise InputError([f'input: {exc}']) from exc
    except json.JSONDecodeError as exc:
        raise InputError([f'input: not JSON ({exc.msg} at line {exc.lineno})']) from exc


def _dispatch(args):
    if args.command == 'decide':
        data = _load_input(args.input)
        verdict = decide(data)
        if args.verify_pr is not None:
            verdict = verify_pr(data, verdict, _pr_state(args.repo, args.verify_pr))
        return verdict
    if args.command == 'health':
        return health(args.repo, args.branch, args.since, args.until,
                      args.outcomes, args.max_per_1000, args.min_merges, args.ref)
    if args.command == 'setup':
        return setup(args.repo, args.ref, args.since)
    if args.paths:
        paths = args.paths
    elif args.nul:
        paths = [name for name in sys.stdin.read().split('\0') if name]
    else:
        paths = [line.strip() for line in sys.stdin if line.strip()]
    return policy_chain(args.root, paths, args.ref)


def main(argv=None):
    args = _parser().parse_args(argv)
    try:
        result = _dispatch(args)
    except InputError as exc:
        print(json.dumps({'error': exc.problems}, indent=2), file=sys.stderr)
        return 2
    except Exception as exc:  # a fault here must read as "no verdict", never as a verdict
        print(json.dumps({'fault': f'{type(exc).__name__}: {exc}'}, indent=2), file=sys.stderr)
        return 3
    print(json.dumps(result, indent=2))
    if args.command == 'decide' and args.require_land and not result['may_land']:
        return 1
    if args.command == 'setup' and args.require_ready and not result['ready']:
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
