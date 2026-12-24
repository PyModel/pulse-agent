#!/usr/bin/env python3
"""Tests for the autonomous-pr gate. Standard library only: python3 -m unittest discover -s tests"""
import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.realpath(__file__))
SKILL = os.path.dirname(HERE)
SCRIPT = os.path.join(SKILL, 'scripts', 'gate.py')
sys.path.insert(0, os.path.join(SKILL, 'scripts'))

import gate  # noqa: E402

HEAD = '1' * 40
OLD = '2' * 40
GIT_ENV = {
    **os.environ,
    'GIT_AUTHOR_NAME': 'Gate Test',
    'GIT_AUTHOR_EMAIL': 'gate-test@example.invalid',
    'GIT_COMMITTER_NAME': 'Gate Test',
    'GIT_COMMITTER_EMAIL': 'gate-test@example.invalid',
    'GIT_CONFIG_GLOBAL': os.devnull,
    'GIT_CONFIG_SYSTEM': os.devnull,
}


def example():
    with open(os.path.join(SKILL, 'assets', 'gate-input.example.json'), encoding='utf-8') as handle:
        return json.load(handle)


def hit(data, kind):
    for floor in data['floors']:
        if floor['kind'] == kind:
            floor['hit'] = True
            return data
    raise AssertionError(f'no floor {kind}')


def approve(data, human='owner', sha=HEAD, **extra):
    data['approvals'].append({'human': human, 'sha': sha, **extra})
    return data


class DecideClassTest(unittest.TestCase):
    def test_one_account_cannot_fill_two_seats(self):
        for alias in ('Owner', '@owner', '@OWNER'):
            data = hit(example(), 'billing')
            data['humans'] = ['owner', alias]
            approve(approve(data), alias)
            with self.assertRaises(gate.InputError):
                gate.decide(data)

    def test_documented_example_is_a_clean_zero_human_landing(self):
        verdict = gate.decide(example())
        self.assertEqual(verdict['verdict'], '0_HUMAN')
        self.assertTrue(verdict['may_land'])
        self.assertEqual(verdict['blocked_by'], [])
        self.assertEqual(verdict['signals_required'], ['tests', 'review', 'security', 'scope'])

    def test_classifier_asking_for_a_human_blocks_until_the_owner_approves_at_head(self):
        data = example()
        data['classifiers']['decisions'] = {'needs_human': True, 'why': 'picks a default tip'}
        verdict = gate.decide(data)
        self.assertEqual(verdict['verdict'], '1_HUMAN')
        self.assertFalse(verdict['may_land'])
        self.assertIn('humans: 0 of 1 seat(s) filled', verdict['blocked_by'])
        self.assertTrue(gate.decide(approve(data))['may_land'])

    def test_classifier_may_ask_for_two_humans(self):
        data = example()
        data['humans'] = ['owner', 'second']
        data['classifiers']['risk'] = {'needs_human': True, 'humans': 2}
        self.assertEqual(gate.decide(data)['verdict'], '2_HUMAN')

    def test_floor_hit_sets_its_class(self):
        data = hit(example(), 'policy')
        self.assertEqual(gate.decide(data)['verdict'], '1_HUMAN')
        data = hit(example(), 'billing')
        data['humans'] = ['owner', 'second']
        verdict = gate.decide(approve(approve(data), 'second'))
        self.assertEqual(verdict['verdict'], '2_HUMAN')
        self.assertEqual(verdict['seats_short'], 0)
        self.assertTrue(verdict['may_land'])

    def test_two_human_class_with_one_human_reports_the_short_seat_and_asks_for_a_second_review(self):
        data = approve(hit(example(), 'billing'))
        verdict = gate.decide(data)
        self.assertEqual(verdict['verdict'], '2_HUMAN')
        self.assertEqual((verdict['humans_required'], verdict['humans_available'], verdict['seats_short']), (1, 1, 1))
        self.assertIn('second_review', verdict['signals_required'])
        self.assertIn('signal second_review: not_run', verdict['blocked_by'])
        data['signals']['second_review'] = {'state': 'pass', 'sha': HEAD, 'open_must_fix': 0}
        self.assertTrue(gate.decide(data)['may_land'])

    def test_tripwire_and_missing_policy_each_take_the_owner_seat(self):
        data = example()
        data['tripwire'] = True
        self.assertEqual(gate.decide(data)['verdict'], '1_HUMAN')
        data = example()
        data['policy_files'] = []
        verdict = gate.decide(data)
        self.assertEqual(verdict['verdict'], '1_HUMAN')
        self.assertFalse(verdict['may_land'])


class DecideSignalTest(unittest.TestCase):
    def blocked(self, mutate):
        data = example()
        mutate(data)
        verdict = gate.decide(data)
        self.assertFalse(verdict['may_land'])
        return verdict['blocked_by']

    def test_each_non_pass_state_blocks(self):
        for state in ('fail', 'pending', 'not_run'):
            with self.subTest(state=state):
                found = self.blocked(lambda d: d['signals']['tests'].update(state=state))
                self.assertIn(f'signal tests: {state}', found)

    def test_missing_signal_counts_as_not_run(self):
        self.assertIn('signal security: not_run', self.blocked(lambda d: d['signals'].pop('security')))

    def test_pass_on_another_sha_is_stale(self):
        found = self.blocked(lambda d: d['signals']['review'].update(sha=OLD))
        self.assertIn(f'signal review: stale, ran on {OLD[:12]}', found)

    def test_review_needs_a_zero_must_fix_count(self):
        self.assertIn('signal review: 2 must-fix finding(s) open',
                      self.blocked(lambda d: d['signals']['review'].update(open_must_fix=2)))
        self.assertIn('signal review: open_must_fix count missing',
                      self.blocked(lambda d: d['signals']['review'].pop('open_must_fix')))

    def test_draft_blocks(self):
        self.assertIn('draft: mark the PR ready first', self.blocked(lambda d: d.update(draft=True)))

    def test_extra_signal_is_required(self):
        found = self.blocked(lambda d: d.update(extra_signals=['e2e']))
        self.assertIn('signal e2e: not_run', found)


class DecideApprovalTest(unittest.TestCase):
    def one_human(self):
        data = example()
        data['classifiers']['risk'] = {'needs_human': True}
        return data

    def test_approval_from_an_unlisted_name_fills_no_seat(self):
        verdict = gate.decide(approve(self.one_human(), 'claude-reviewer'))
        self.assertEqual(verdict['humans_counted'], [])
        self.assertFalse(verdict['may_land'])

    def test_stale_approval_carries_only_inside_the_comments_with_no_new_scope_or_risk(self):
        carry = {'within_comments': True, 'adds_scope': False, 'adds_risk': False}
        data = approve(self.one_human(), sha=OLD, class_at_approval=1, carry=carry)
        self.assertTrue(gate.decide(data)['may_land'])
        for key, value in (('within_comments', False), ('adds_scope', True), ('adds_risk', True)):
            with self.subTest(key=key):
                data = approve(self.one_human(), sha=OLD, class_at_approval=1, carry={**carry, key: value})
                verdict = gate.decide(data)
                self.assertFalse(verdict['may_land'])
                self.assertEqual(verdict['reapproval_needed'], ['owner'])

    def test_stale_approval_without_carry_answers_needs_reapproval(self):
        verdict = gate.decide(approve(self.one_human(), sha=OLD))
        self.assertEqual(verdict['reapproval_needed'], ['owner'])

    def test_carry_ends_when_the_class_rose_since_the_approval(self):
        carry = {'within_comments': True, 'adds_scope': False, 'adds_risk': False}
        data = hit(example(), 'auth')
        data['humans'] = ['owner', 'second']
        approve(data, sha=OLD, class_at_approval=1, carry=carry)
        approve(data, 'second')
        verdict = gate.decide(data)
        self.assertEqual(verdict['humans_counted'], ['second'])
        self.assertEqual(verdict['reapproval_needed'], ['owner'])

    def test_fresh_approval_replaces_a_stale_one_from_the_same_human(self):
        data = approve(approve(self.one_human(), sha=OLD))
        verdict = gate.decide(data)
        self.assertEqual(verdict['humans_counted'], ['owner'])
        self.assertEqual(verdict['reapproval_needed'], [])
        data = hit(example(), 'billing')
        data['humans'] = ['owner', 'second']
        verdict = gate.decide(approve(approve(data, sha=OLD)))
        self.assertEqual(verdict['blocked_by'], ['humans: 1 of 2 seat(s) filled'])
        self.assertEqual(verdict['reapproval_needed'], [])


class DecideBreakGlassTest(unittest.TestCase):
    def incident(self, waive):
        data = example()
        data['signals']['security'] = {'state': 'pending'}
        data['waivable_signals'] = ['security', 'tests']
        data['break_glass'] = {'active': True, 'declared_by': 'owner', 'waive': waive}
        return data

    def test_declared_by_an_approving_human_waives_a_waivable_signal(self):
        verdict = gate.decide(approve(self.incident(['security'])))
        self.assertEqual(verdict['verdict'], '1_HUMAN')
        self.assertTrue(verdict['may_land'])
        self.assertEqual(verdict['waived'], ['security'])
        self.assertEqual(verdict['follow_up'], [f'run security on {HEAD[:12]} after landing'])

    def test_needs_the_declaring_human_to_approve(self):
        verdict = gate.decide(self.incident(['security']))
        self.assertFalse(verdict['may_land'])
        self.assertIn('break glass: owner has no approval that holds at this head', verdict['blocked_by'])

    def test_tests_are_never_waived_even_when_the_policy_lists_them(self):
        data = approve(self.incident(['security', 'tests']))
        data['signals']['tests'] = {'state': 'fail'}
        verdict = gate.decide(data)
        self.assertFalse(verdict['may_land'])
        self.assertIn('break glass cannot waive tests', verdict['blocked_by'])
        self.assertIn('signal tests: fail', verdict['blocked_by'])

    def test_declared_by_must_be_a_listed_human(self):
        data = self.incident(['security'])
        data['break_glass']['declared_by'] = 'worker'
        with self.assertRaises(gate.InputError):
            gate.decide(data)


class DecideInputTest(unittest.TestCase):
    def problems(self, mutate):
        data = example()
        mutate(data)
        with self.assertRaises(gate.InputError) as caught:
            gate.decide(data)
        return caught.exception.problems

    def test_every_built_in_floor_needs_an_answer(self):
        for kind in gate.REQUIRED_FLOORS:
            with self.subTest(kind=kind):
                def drop(data, kind=kind):
                    data['floors'] = [f for f in data['floors'] if f['kind'] != kind]
                self.assertIn(f'floors: built-in kind {kind} has no answer', self.problems(drop))

    def test_floor_class_zero_is_refused(self):
        self.assertIn('floors[billing].class: must be 1 or 2',
                      self.problems(lambda d: d['floors'][0].update({'class': 0})))

    def test_every_built_in_classifier_needs_an_answer(self):
        self.assertIn('classifiers: architecture has no answer',
                      self.problems(lambda d: d['classifiers'].pop('architecture')))

    def test_unknown_answers_are_refused_rather_than_read_as_false(self):
        self.assertIn('classifiers[risk].needs_human: must be true or false',
                      self.problems(lambda d: d['classifiers']['risk'].update(needs_human='unsure')))
        self.assertIn('floors[auth].hit: must be true or false',
                      self.problems(lambda d: d['floors'][2].update(hit=None)))
        self.assertIn('tripwire: must be true or false', self.problems(lambda d: d.pop('tripwire')))

    def test_unknown_signal_state_and_short_sha_are_refused(self):
        self.assertTrue(any('signals[tests].state' in p
                            for p in self.problems(lambda d: d['signals']['tests'].update(state='green'))))
        self.assertIn('head_sha: must be a 40-hex commit SHA', self.problems(lambda d: d.update(head_sha='1111111')))

    def test_empty_short_seat_signals_is_refused(self):
        self.assertIn('short_seat_signals: must name at least one signal',
                      self.problems(lambda d: d.update(short_seat_signals=[])))

    def test_short_seat_signals_must_add_a_signal_beyond_the_always_required_ones(self):
        expected = 'short_seat_signals: must name a signal beyond tests, review, security, scope, lint'
        self.assertIn(expected, self.problems(
            lambda d: d.update(short_seat_signals=['tests', 'lint'], extra_signals=['lint'])))
        data = example()
        data['short_seat_signals'] = ['tests', 'second_review']
        self.assertEqual(gate.validate(data), [])

    def test_all_problems_are_reported_together(self):
        found = self.problems(lambda d: (d.pop('humans'), d.pop('draft')))
        self.assertEqual(len(found), 2)


class CliTest(unittest.TestCase):
    def run_gate(self, *args, stdin=None):
        return subprocess.run([sys.executable, SCRIPT, *args], input=stdin, capture_output=True, text=True)

    def test_decide_prints_the_verdict_and_require_land_sets_the_exit_code(self):
        data = example()
        done = self.run_gate('decide', '--input', '-', '--require-land', stdin=json.dumps(data))
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertTrue(json.loads(done.stdout)['may_land'])
        data['signals']['tests']['state'] = 'fail'
        done = self.run_gate('decide', '--input', '-', '--require-land', stdin=json.dumps(data))
        self.assertEqual(done.returncode, 1)
        self.assertFalse(json.loads(done.stdout)['may_land'])
        done = self.run_gate('decide', '--input', '-', stdin=json.dumps(data))
        self.assertEqual(done.returncode, 0)

    def test_invalid_input_exits_2_with_no_verdict(self):
        for payload in ('not json', '[]', json.dumps({'head_sha': HEAD})):
            with self.subTest(payload=payload[:12]):
                done = self.run_gate('decide', '--input', '-', stdin=payload)
                self.assertEqual(done.returncode, 2)
                self.assertEqual(done.stdout, '')
                self.assertIn('error', json.loads(done.stderr))

    def test_missing_input_file_exits_2(self):
        done = self.run_gate('decide', '--input', os.path.join(tempfile.gettempdir(), 'no-such-gate-input.json'))
        self.assertEqual(done.returncode, 2)


class RepoCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.repo = os.path.join(self.tmp.name, 'repo')
        os.mkdir(self.repo)
        self.day = 1
        self.git('init', '-q', '-b', 'main')

    def git(self, *args):
        stamp = f'2026-11-{self.day:02d}T12:00:00+00:00'
        env = {**GIT_ENV, 'GIT_AUTHOR_DATE': stamp, 'GIT_COMMITTER_DATE': stamp}
        done = subprocess.run(['git', '-C', self.repo, *args], capture_output=True, text=True, env=env)
        self.assertEqual(done.returncode, 0, done.stderr)
        return done.stdout.strip()

    def commit(self, subject, body=''):
        self.day += 1
        with open(os.path.join(self.repo, 'file.txt'), 'a', encoding='utf-8') as handle:
            handle.write(subject + '\n')
        self.git('add', 'file.txt')
        message = ['-m', subject] + (['-m', body] if body else [])
        self.git('commit', '-q', *message)
        return self.git('rev-parse', 'HEAD')

    def health(self, **kwargs):
        window = {'since': '2026-11-01T00:00:00+00:00', 'until': '2026-11-30T00:00:00+00:00'}
        return gate.health(self.repo, 'main', **{**window, **kwargs})

    def ledger(self, *rows):
        path = os.path.join(self.tmp.name, 'outcomes.jsonl')
        with open(path, 'w', encoding='utf-8') as handle:
            for row in rows:
                handle.write((row if isinstance(row, str) else json.dumps(row)) + '\n')
        return path


class HealthTest(RepoCase):
    def test_squash_history_counts_reverts_but_not_fix_forwards_or_reapplies(self):
        self.commit('Add menu sort (#1)')
        self.commit('Add tips (#2)')
        revert = self.commit('Revert "Add tips (#2)" (#3)')
        self.commit('Fix tip rounding (#4)')
        self.commit('Revert "Revert "Add tips (#2)" (#3)" (#5)')
        report = self.health()
        self.assertEqual((report['merged'], report['reverts'], report['per_1000']), (5, 1, 200.0))
        self.assertEqual(report['revert_shas'], [revert])

    def test_revert_with_an_edited_subject_is_found_by_its_body(self):
        first = self.commit('Add tips (#2)')
        self.commit('Back out tips (#3)', f'This reverts commit {first}.')
        self.assertEqual(self.health()['reverts'], 1)

    def test_merge_commit_history_finds_the_revert_inside_the_merged_branch(self):
        self.commit('Add menu sort')
        added = self.commit('Add tips')
        self.git('switch', '-q', '-c', 'revert-tips')
        self.day += 1
        self.git('revert', '--no-edit', added)
        self.git('switch', '-q', 'main')
        self.day += 1
        self.git('merge', '-q', '--no-ff', 'revert-tips', '-m', 'Merge pull request #3 from o/revert-tips')
        report = self.health()
        self.assertEqual((report['merged'], report['reverts']), (3, 1))

    def test_window_with_nothing_landed_reports_no_rate_and_no_breach(self):
        self.commit('Add menu sort (#1)')
        report = self.health(since='2027-01-01T00:00:00+00:00', until='2027-02-01T00:00:00+00:00', max_per_1000=5.0)
        self.assertEqual((report['merged'], report['per_1000'], report['rate_breach']), (0, None, None))
        self.assertFalse(report['tripwire'])

    def test_unrecorded_revert_sets_the_tripwire_until_a_row_cites_it(self):
        self.commit('Add tips (#2)')
        revert = self.commit('Revert "Add tips (#2)" (#3)')
        report = self.health()
        self.assertTrue(report['tripwire'])
        self.assertEqual(report['unrecorded_reverts'], [revert])
        row = {'id': 'O1', 'kind': 'revert', 'status': 'closed', 'class_at_merge': 1, 'revert_sha': revert[:12]}
        report = self.health(outcomes=self.ledger(row))
        self.assertFalse(report['tripwire'])
        self.assertEqual(report['unrecorded_reverts'], [])

    def test_open_outcome_from_a_zero_human_landing_sets_the_tripwire(self):
        self.commit('Add menu sort (#1)')
        rows = [
            {'id': 'O1', 'kind': 'incident', 'status': 'open', 'class_at_merge': 0},
            {'id': 'O2', 'kind': 'incident', 'status': 'closed', 'class_at_merge': 0},
            {'id': 'O3', 'kind': 'incident', 'status': 'open', 'class_at_merge': 1},
            {'id': 'O4', 'kind': 'blocked_slice', 'status': 'open', 'class_at_merge': None},
        ]
        report = self.health(outcomes=self.ledger(*rows))
        self.assertTrue(report['tripwire'])
        self.assertEqual(report['open_zero_human_outcomes'], ['O1'])

    def test_named_ledger_file_that_is_missing_sets_the_tripwire(self):
        self.commit('Add menu sort (#1)')
        gone = os.path.join(self.repo, 'policy', 'outcome.jsonl')
        report = self.health(outcomes=gone)
        self.assertTrue(report['tripwire'])
        self.assertEqual(report['reasons'], [f'outcomes ledger {gone} not found'])

    def test_ledger_row_without_class_at_merge_is_refused_not_a_fault(self):
        self.commit('Add menu sort (#1)')
        path = self.ledger({'id': 'O1', 'kind': 'incident', 'status': 'open'})
        with self.assertRaises(gate.InputError) as caught:
            self.health(outcomes=path)
        self.assertIn(':1: class_at_merge is missing', caught.exception.problems[0])

    def test_revert_of_a_reapply_counts_as_a_revert(self):
        self.commit('Add tips (#2)')
        self.commit('Revert "Add tips (#2)" (#3)')
        self.commit('Revert "Revert "Add tips (#2)" (#3)" (#5)', 'This reverts commit ' + '3' * 40 + '.')
        third = self.commit('Revert "Revert "Revert "Add tips (#2)" (#3)" (#5)" (#6)')
        self.commit('Reapply "Add tips (#2)" (#7)', 'This reverts commit ' + '4' * 40 + '.')
        fifth = self.commit('Revert "Reapply "Add tips (#2)" (#7)" (#8)')
        report = self.health()
        self.assertEqual(report['reverts'], 3)
        self.assertEqual(report['revert_shas'][:2], [fifth, third])

    def test_rate_is_judged_only_at_min_merges(self):
        self.commit('Add tips (#2)')
        revert = self.commit('Revert "Add tips (#2)" (#3)')
        row = {'id': 'O1', 'kind': 'revert', 'status': 'closed', 'class_at_merge': 1, 'revert_sha': revert}
        path = self.ledger(row)
        self.assertIsNone(self.health(outcomes=path, max_per_1000=5.0, min_merges=50)['rate_breach'])
        report = self.health(outcomes=path, max_per_1000=5.0, min_merges=2)
        self.assertTrue(report['rate_breach'])
        self.assertTrue(report['tripwire'])

    def test_malformed_ledger_is_refused_with_its_line_number(self):
        self.commit('Add menu sort (#1)')
        path = self.ledger({'id': 'O1', 'kind': 'incident', 'status': 'open', 'class_at_merge': 0}, '{not json')
        with self.assertRaises(gate.InputError) as caught:
            self.health(outcomes=path)
        self.assertIn(f'{path}:2', caught.exception.problems[0])
        path = self.ledger({'id': 'O1', 'kind': 'oops', 'status': 'open', 'class_at_merge': 0})
        with self.assertRaises(gate.InputError):
            self.health(outcomes=path)

    def test_unknown_branch_and_non_repo_are_refused(self):
        self.commit('Add menu sort (#1)')
        with self.assertRaises(gate.InputError):
            gate.health(self.repo, 'no-such-branch', '2026-11-01T00:00:00+00:00')
        with self.assertRaises(gate.InputError):
            gate.health(self.repo, '--all', '2026-11-01T00:00:00+00:00')
        with self.assertRaises(gate.InputError):
            gate.health(self.tmp.name, 'main', '2026-11-01T00:00:00+00:00')


SINCE = '2026-11-01T00:00:00+00:00'
POLICY_READY = '''# POLICY

## Humans
- owner: sam      <!-- the person who asks for changes -->

## Signals
| Name | Source |
| --- | --- |
| tests | `python3 -m unittest discover -s tests` |
| security | the security-review skill |

## Outcomes
- ledger: policy/outcomes.jsonl
'''
POLICY_TEMPLATE = POLICY_READY.replace('sam ', '<handle> ').replace('the security-review skill', '<none yet>')


class SetupTest(RepoCase):
    def land(self, subject, files):
        self.day += 1
        for path, text in files.items():
            target = os.path.join(self.repo, path)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with open(target, 'w', encoding='utf-8') as handle:
                handle.write(text)
        self.git('add', '-A')
        self.git('commit', '-q', '-m', subject)
        return self.git('rev-parse', 'HEAD')

    def test_repo_with_no_policy_lists_everything_it_needs(self):
        self.commit('Add menu sort (#1)')
        report = gate.setup(self.repo, 'main', SINCE)
        self.assertFalse(report['ready'])
        self.assertEqual(report['missing'], ['policy', 'humans', 'tests', 'security', 'ledger'])
        self.assertTrue(all(c['fix'] for c in report['checks'] if not c['ok']))

    def test_template_placeholders_do_not_count_as_named(self):
        self.land('Add policy template', {'POLICY.md': POLICY_TEMPLATE, 'policy/outcomes.jsonl': ''})
        report = gate.setup(self.repo, 'main', SINCE)
        self.assertEqual(report['missing'], ['humans', 'security'])

    def test_ready_when_the_policy_names_everything_and_the_ledger_is_landed(self):
        self.land('Add policy', {'POLICY.md': POLICY_READY, 'policy/outcomes.jsonl': ''})
        report = gate.setup(self.repo, 'main', SINCE)
        self.assertTrue(report['ready'], report)
        self.assertEqual(report['missing'], [])

    def test_revert_without_a_row_keeps_the_repo_unready_until_the_ledger_cites_it(self):
        self.land('Add policy', {'POLICY.md': POLICY_READY, 'policy/outcomes.jsonl': ''})
        self.commit('Add tips (#2)')
        revert = self.commit('Revert "Add tips (#2)" (#3)')
        report = gate.setup(self.repo, 'main', SINCE)
        self.assertEqual(report['missing'], ['reverts'])
        self.assertIn(revert[:12], report['checks'][-1]['detail'])
        row = {'id': 'O1', 'kind': 'revert', 'status': 'closed', 'class_at_merge': 1, 'revert_sha': revert}
        self.land('Record the revert', {'policy/outcomes.jsonl': json.dumps(row) + '\n'})
        self.assertTrue(gate.setup(self.repo, 'main', SINCE)['ready'])

    def test_policy_is_read_from_the_ref_not_from_an_unmerged_branch(self):
        self.commit('Add menu sort (#1)')
        self.git('switch', '-q', '-c', 'chore/policy')
        self.land('Add policy', {'POLICY.md': POLICY_READY, 'policy/outcomes.jsonl': ''})
        self.assertIn('policy', gate.setup(self.repo, 'main', SINCE)['missing'])
        self.assertTrue(gate.setup(self.repo, 'chore/policy', SINCE)['ready'])

    def test_malformed_ledger_and_unknown_ref_are_refused(self):
        self.land('Add policy', {'POLICY.md': POLICY_READY, 'policy/outcomes.jsonl': '{not json\n'})
        with self.assertRaises(gate.InputError) as caught:
            gate.setup(self.repo, 'main', SINCE)
        self.assertIn('main:policy/outcomes.jsonl:1', caught.exception.problems[0])
        for ref in ('no-such-ref', '--all'):
            with self.subTest(ref=ref):
                with self.assertRaises(gate.InputError):
                    gate.setup(self.repo, ref, SINCE)

    def test_cli_require_ready_sets_the_exit_code(self):
        self.commit('Add menu sort (#1)')
        base = [sys.executable, SCRIPT, 'setup', '--repo', self.repo, '--ref', 'main', '--since', SINCE]
        done = subprocess.run(base, capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertFalse(json.loads(done.stdout)['ready'])
        self.assertEqual(subprocess.run(base + ['--require-ready'], capture_output=True, text=True).returncode, 1)


class HealthRefTest(RepoCase):
    LEDGER = 'policy/outcomes.jsonl'

    def write_ledger(self, subject, *rows):
        self.day += 1
        target = os.path.join(self.repo, self.LEDGER)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, 'w', encoding='utf-8') as handle:
            for row in rows:
                handle.write(json.dumps(row) + '\n')
        self.git('add', self.LEDGER)
        self.git('commit', '-q', '-m', subject)

    def test_ledger_edit_on_an_unmerged_branch_does_not_clear_the_tripwire(self):
        self.write_ledger('Add ledger')
        self.commit('Add tips (#2)')
        revert = self.commit('Revert "Add tips (#2)" (#3)')
        self.git('switch', '-q', '-c', 'chore/record-revert')
        row = {'id': 'O1', 'kind': 'revert', 'status': 'closed', 'class_at_merge': 1, 'revert_sha': revert}
        self.write_ledger('Record the revert', row)
        on_main = self.health(ref='main', outcomes=self.LEDGER)
        self.assertTrue(on_main['tripwire'])
        self.assertEqual(on_main['unrecorded_reverts'], [revert])
        self.assertEqual(on_main['outcomes_file'], f'main:{self.LEDGER}')
        on_branch = self.health(ref='chore/record-revert', outcomes=self.LEDGER)
        self.assertFalse(on_branch['tripwire'], on_branch['reasons'])
        self.assertEqual(on_branch['branch'], 'chore/record-revert')

    def test_open_zero_human_outcome_at_the_ref_trips_and_a_named_ledger_that_is_missing_trips(self):
        self.commit('Add menu sort (#1)')
        missing = self.health(ref='main', outcomes=self.LEDGER)
        self.assertEqual((missing['tripwire'], missing['outcomes_file']), (True, None))
        self.assertEqual(missing['reasons'], [f'outcomes ledger main:{self.LEDGER} not found'])
        self.assertFalse(self.health(ref='main')['tripwire'])
        self.write_ledger('Add ledger', {'id': 'O1', 'kind': 'incident', 'status': 'open', 'class_at_merge': 0})
        self.git('switch', '-q', '-c', 'feat/other')
        self.git('rm', '-q', self.LEDGER)
        self.git('commit', '-q', '-m', 'Drop the ledger')
        self.assertEqual(self.health(ref='main', outcomes=self.LEDGER)['open_zero_human_outcomes'], ['O1'])

    def test_cli_accepts_ref(self):
        self.commit('Add menu sort (#1)')
        done = subprocess.run([sys.executable, SCRIPT, 'health', '--repo', self.repo, '--ref', 'main',
                               '--since', SINCE, '--outcomes', self.LEDGER], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(json.loads(done.stdout)['branch'], 'main')


class VerifyPrTest(unittest.TestCase):
    def approved(self, **state):
        data = approve(hit(example(), 'policy'))
        review = {'author': {'login': 'Owner'}, 'state': 'APPROVED', 'commit': {'oid': HEAD}}
        return data, {'headRefOid': HEAD, 'isDraft': False, 'reviews': [review], **state}

    def verify(self, data, state):
        return gate.verify_pr(data, gate.decide(data), state)

    def test_approval_github_confirms_at_the_head_may_land(self):
        verdict = self.verify(*self.approved())
        self.assertTrue(verdict['may_land'], verdict['blocked_by'])
        self.assertEqual((verdict['verified_pr'], verdict['session_approvals']), (True, []))

    def test_moved_head_and_draft_block(self):
        verdict = self.verify(*self.approved(headRefOid=OLD, isDraft=True))
        self.assertFalse(verdict['may_land'])
        self.assertEqual(verdict['blocked_by'], [f'pr head is {OLD[:12]}, the input judged {HEAD[:12]}',
                                                 'draft: GitHub shows the PR as a draft'])

    def test_approval_github_does_not_show_blocks(self):
        blocker = 'approval by owner: GitHub shows no approving review at the SHA the input names'
        for reviews in ([], [{'author': {'login': 'owner'}, 'state': 'APPROVED', 'commit': {'oid': OLD}}],
                        [{'author': {'login': 'other'}, 'state': 'APPROVED', 'commit': {'oid': HEAD}}],
                        [{'author': {'login': 'owner'}, 'state': 'APPROVED', 'commit': {'oid': HEAD}},
                         {'author': {'login': 'owner'}, 'state': 'CHANGES_REQUESTED', 'commit': {'oid': HEAD}}]):
            verdict = self.verify(*self.approved(reviews=reviews))
            self.assertEqual((verdict['may_land'], verdict['blocked_by']), (False, [blocker]), reviews)

    def test_session_approval_is_listed_not_checked_against_github(self):
        data, state = self.approved(reviews=[])
        data['approvals'][0]['via'] = 'session'
        verdict = self.verify(data, state)
        self.assertTrue(verdict['may_land'])
        self.assertEqual(verdict['session_approvals'], ['owner'])

    def test_cli_verify_pr_reads_github_and_sets_the_exit_code(self):
        data, state = self.approved(reviews=[])
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, 'in.json')
            with open(path, 'w', encoding='utf-8') as handle:
                json.dump(data, handle)
            out = io.StringIO()
            with mock.patch.object(gate, '_pr_state', return_value=state) as read, \
                    contextlib.redirect_stdout(out):
                code = gate.main(['decide', '--input', path, '--require-land', '--verify-pr', '7'])
        self.assertEqual(code, 1)
        read.assert_called_once_with('.', 7)
        self.assertFalse(json.loads(out.getvalue())['may_land'])

    def test_missing_gh_is_reported_as_input_not_a_fault(self):
        with mock.patch.object(gate.subprocess, 'run', side_effect=FileNotFoundError('gh')):
            with self.assertRaises(gate.InputError):
                gate._pr_state('.', 7)


class InlineReadsTest(unittest.TestCase):
    def test_verdict_names_the_reads_the_operator_did_itself(self):
        with open(os.path.join(SKILL, 'assets', 'gate-input.example.json'), encoding='utf-8') as handle:
            data = json.load(handle)
        self.assertEqual(gate.decide(data)['inline_reads'], [])
        data['signals']['review']['source'] = 'inline'
        data['signals']['tests']['source'] = 'local fallback'
        data['classifiers']['risk']['source'] = 'inline'
        verdict = gate.decide(data)
        self.assertEqual(verdict['inline_reads'], ['classifier risk', 'signal review'])
        self.assertTrue(verdict['may_land'])


class FaultTest(unittest.TestCase):
    def test_fault_in_the_script_exits_3_with_no_verdict(self):
        source = os.path.join(SKILL, 'assets', 'gate-input.example.json')
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(gate, 'decide', side_effect=RuntimeError('boom')):
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = gate.main(['decide', '--input', source, '--require-land'])
        self.assertEqual(code, 3)
        self.assertEqual(out.getvalue(), '')
        self.assertEqual(json.loads(err.getvalue()), {'fault': 'RuntimeError: boom'})

    def test_hung_or_missing_git_is_reported_not_waited_out(self):
        hung = subprocess.TimeoutExpired('git', gate.GIT_TIMEOUT_SECONDS)
        for failure, message in ((hung, 'timed out'), (FileNotFoundError(), 'git: not found on PATH')):
            with self.subTest(message=message):
                with mock.patch.object(gate.subprocess, 'run', side_effect=failure):
                    with self.assertRaises(gate.InputError) as caught:
                        gate.health('.', 'main', SINCE)
                self.assertIn(message, caught.exception.problems[0])


class PolicyChainRefTest(RepoCase):
    def setUp(self):
        super().setUp()
        for policy in ('POLICY.md', 'services/billing/POLICY.md'):
            target = os.path.join(self.repo, policy)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with open(target, 'w', encoding='utf-8') as handle:
                handle.write('# POLICY\n')
        self.git('add', '-A')
        self.git('commit', '-q', '-m', 'Add policy')
        self.git('switch', '-q', '-c', 'feat/loosen')
        self.git('rm', '-q', 'services/billing/POLICY.md')
        self.git('commit', '-q', '-m', 'Drop the billing policy')

    def test_ref_reads_the_policy_of_that_revision_not_the_checked_out_branch(self):
        path = 'services/billing/charge.py'
        nested = os.path.join('services', 'billing', 'POLICY.md')
        self.assertEqual(gate.policy_chain(self.repo, [path])['paths'][path], ['POLICY.md'])
        report = gate.policy_chain(self.repo, [path, 'README.md'], ref='main')
        self.assertEqual(report['paths'], {path: [nested, 'POLICY.md'], 'README.md': ['POLICY.md']})
        self.assertEqual(report['ref'], 'main')

    def test_ref_refuses_a_path_outside_the_root_and_an_unknown_revision(self):
        for bad in ('../elsewhere/file.py', '/etc/passwd', '..'):
            with self.subTest(path=bad):
                with self.assertRaises(gate.InputError):
                    gate.policy_chain(self.repo, [bad], ref='main')
        with self.assertRaises(gate.InputError):
            gate.policy_chain(self.repo, ['README.md'], ref='no-such-ref')
        with self.assertRaises(gate.InputError):
            gate.policy_chain(self.repo, ['README.md'], ref='--all')

    def test_cli_accepts_ref(self):
        done = subprocess.run([sys.executable, SCRIPT, 'policy-chain', '--root', self.repo, '--ref', 'main',
                               'services/billing/charge.py'], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(len(json.loads(done.stdout)['policy_files']), 2)


class PolicyChainTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = os.path.join(self.tmp.name, 'repo')
        for folder in ('services/billing/api', 'web/src', 'docs'):
            os.makedirs(os.path.join(self.root, folder))
        for policy in ('POLICY.md', 'services/billing/POLICY.md'):
            with open(os.path.join(self.root, policy), 'w', encoding='utf-8') as handle:
                handle.write('# POLICY\n')

    def test_nearest_policy_comes_first_and_deleted_files_still_resolve(self):
        report = gate.policy_chain(self.root, ['services/billing/api/charge.py', 'web/src/gone.ts', 'POLICY.md'])
        self.assertEqual(report['paths']['services/billing/api/charge.py'],
                         [os.path.join('services', 'billing', 'POLICY.md'), 'POLICY.md'])
        self.assertEqual(report['paths']['web/src/gone.ts'], ['POLICY.md'])
        self.assertEqual(report['paths']['POLICY.md'], ['POLICY.md'])
        self.assertEqual(report['uncovered'], [])

    def test_repo_without_a_policy_lists_every_path_as_uncovered(self):
        os.remove(os.path.join(self.root, 'POLICY.md'))
        report = gate.policy_chain(self.root, ['docs/readme.md', 'services/billing/api/charge.py'])
        self.assertEqual(report['uncovered'], ['docs/readme.md'])
        self.assertEqual(report['policy_files'], [os.path.join('services', 'billing', 'POLICY.md')])

    def test_path_outside_the_root_is_refused(self):
        with self.assertRaises(gate.InputError):
            gate.policy_chain(self.root, ['../elsewhere/file.py'])

    def test_git_quoted_path_is_refused(self):
        with self.assertRaises(gate.InputError) as caught:
            gate.policy_chain(self.root, ['"services/billing/caf\\303\\251.py"'])
        self.assertIn('quoted by git', caught.exception.problems[0])

    def test_cli_reads_nul_separated_paths_with_z(self):
        done = subprocess.run([sys.executable, SCRIPT, 'policy-chain', '--root', self.root, '-z'],
                              input='services/billing/caf\u00e9 x.py\0web/src/app.ts\0',
                              capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(done.returncode, 0, done.stderr)
        paths = json.loads(done.stdout)['paths']
        self.assertEqual(paths['services/billing/caf\u00e9 x.py'][0], os.path.join('services', 'billing', 'POLICY.md'))
        self.assertEqual(paths['web/src/app.ts'], ['POLICY.md'])

    def test_cli_reads_paths_from_stdin(self):
        done = subprocess.run([sys.executable, SCRIPT, 'policy-chain', '--root', self.root],
                              input='web/src/app.ts\n', capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(json.loads(done.stdout)['paths'], {'web/src/app.ts': ['POLICY.md']})


if __name__ == '__main__':
    unittest.main()
