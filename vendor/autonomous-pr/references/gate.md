# The gate: from a diff to 0_HUMAN, 1_HUMAN or 2_HUMAN

The gate has two halves. A **classifier** reads the diff against the policy and answers yes or no. A **script** composes those answers with the signals and approvals and prints the verdict. Judgement stays in the first half and arithmetic in the second, so a verdict is never written by hand.

## Steps

1. **Pin the diff.** Run `git fetch origin` first. For a PR: `gh pr view <n> --json baseRefName,headRefOid,isDraft` gives `HEAD`, and `BASE` is `git merge-base origin/<baseRefName> <HEAD>`. For a range: `HEAD` is `git rev-parse <head>` and `BASE` is `git merge-base <base> <head>`. Both are 40-hex SHAs. `BASE` is the merge-base, never the base branch's tip: a diff from the tip shows every change landed since the branch point as this change's own. A draft PR stops here.
2. **Resolve the policy** from the default branch, the policy a change is judged by. The fetch in step 1 made the ref current. Run `git -c core.quotepath=off diff --no-renames --name-only -z <BASE> <HEAD> | python3 <skill-dir>/scripts/gate.py policy-chain -z --root <repo> --ref origin/<default>`. `--no-renames` lists both ends of a move, so a file moved out of a subtree is still judged by that subtree's policy; `-z` keeps a path with unusual characters whole. A repo with no remote skips the fetch and uses its local default branch wherever this skill writes `origin/<default>`. Read each listed file with `git show origin/<default>:<path>` and combine them as [policy.md](policy.md) § How files combine says. The working tree stays on its branch.
3. **Classify** with a fresh-context, read-only agent. Its brief holds:
   - § System for the changed paths, the Floors table, and each classifier question with the paths it applies to;
   - the ask: the order's Ask and Slice sections, or for a PR built outside this pipeline its title and linked issue, with any ruling they cite;
   - the two SHAs. It reads the change as git objects (`git diff <BASE> <HEAD>`, `git show <HEAD>:<path>`).

   The worker's report, the rest of the PR body and the review stay out of the brief. It returns `true` or `false` for every floor kind and every classifier, each with one sentence: a `true` names `file:line`, a `false` says what it checked. An answer it cannot settle is `true`. A classifier whose question differs between policy files is answered once per file for that file's paths, and is `true` when any of those answers is; its one `why` carries each file's answer. It sets `humans: 2` only where the policy's question says it asks for two. Save the answers as `RUN/gate/<slice>-<HEAD first 12>.classify.json`.
4. **Read the tripwire** from the same revision: `python3 <skill-dir>/scripts/gate.py health --ref origin/<default> --since "30 days ago" --outcomes <the ledger path POLICY.md § Outcomes names>`. When § Baselines has a revert-rate row, use its window for `--since` and add `--max-per-1000 <N> --min-merges <M>` from it. Copy the printed `tripwire`.
5. **Collect the four signals** for `HEAD` as SKILL.md step 4 describes. When no review exists for this head, run it now ([review.md](review.md)).
6. **Write the input** to `RUN/gate/<slice>-<HEAD first 12>.json` in the shape of [gate-input.example.json](../assets/gate-input.example.json). Every value comes from an observation in this run.
7. **Run** `python3 <skill-dir>/scripts/gate.py decide --input <file>`. Exit 2 names the input field or the argument at fault: repair it and run again. When `signals_required` in the output names a signal the input has no state for (a short seat adds `second_review`), observe that signal and run again. A host with no second model family records `second_review` as `not_run`: the change then waits for a second human or for a host that has one.
8. **Record** the printed JSON: beside the input as `<same name>.verdict.json`, in the run's ledger, and in the PR body under `## Gate`, replacing the block from any earlier head.

Done when the saved verdict names the current head SHA and is the script's output byte for byte, and the PR body, where there is a PR, carries the same block.

## Input fields

| Field | Meaning |
| --- | --- |
| `head_sha` | `HEAD` from step 1 |
| `pr`, `draft` | the PR number and its draft state; `null` and `false` for a range |
| `policy_files` | the chain from step 2; an empty list takes the owner seat |
| `humans` | the handles in POLICY.md § Humans; only these exact names fill a seat |
| `tripwire` | from step 4; `true` pauses zero-human landing |
| `floors` | one row per kind: `kind`, `class` (1 or 2), `hit`, `why`. The seven built-in kinds are required |
| `classifiers` | `risk`, `architecture`, `decisions` and any the repo adds: `needs_human`, `why`, `humans: 2` where the policy asks for two, and `"source": "inline"` for an inline read |
| `signals` | per name: `state`; `sha`, the head it was observed on (the script requires it for a `pass`); `open_must_fix` for a review that ran; optional `source`: `inline`, `local fallback`, or the cause of a `not_run` |
| `extra_signals` | signals POLICY.md § Signals marks as always required beyond `tests`, `review`, `security`, `scope` |
| `short_seat_signals` | signals required only when a seat is short; default `second_review` |
| `approvals` | per approval: `human`, `sha`, `"via": "session"` for one written in this session and not as a GitHub review, and for one given on an earlier head `class_at_approval` and `carry` |
| `break_glass`, `waivable_signals` | § Break glass; leave both out when nobody declared it |

## Reading the verdict

| Verdict | Lands when |
| --- | --- |
| `0_HUMAN` | every required signal passed on the head SHA |
| `1_HUMAN` | the same, and one listed human approved this head |
| `2_HUMAN` | the same, and two listed humans approved this head; every listed human, where the policy lists fewer (§ Seats) |

`may_land` is the only field that permits step 8 of the inner loop. `inline_reads` lists the reads the operator did itself; repeat it wherever the verdict is reported. `blocked_by` is the work list: clear each entry by doing what it names, then run the gate again. `reasons` says why the class is what it is; quote it when asking for a seat.

With `--verify-pr <n>` the script reads the PR from GitHub and adds a blocker for a head that moved, a draft, or an approval with no approving review at the SHA the input names. `session_approvals` lists the approvals it could not check that way; repeat that list wherever the verdict is reported.

## Seats

- A **seat** is filled by a human listed in POLICY.md § Humans who approved the diff at a named SHA: an approving GitHub review, or their written approval in this session after seeing the summary in § Asking for a seat. Record the approval with the head SHA it was given on.
- Reviewers, classifiers, workers and bots fill no seat, whatever their verdict.
- **Short seat.** When the class asks for more humans than the policy lists, the verdict keeps its class (`2_HUMAN`), reports `seats_short`, requires every listed human, and adds the `short_seat_signals`. Tell the owner they are the only human on a two-human change.

## Asking for a seat

One message covers every waiting slice. For each: the PR link and head SHA; what changed, in three lines; the gate's `reasons`; the signal states; and one question with your recommended answer: approve at this SHA, request changes, or rule on the named decision. Record requested changes word for word: they bound what a later push may carry.

## Carry: when an approval survives a push

An approval given on an earlier SHA still fills its seat when all four hold. Check them on `git diff <approved sha> <HEAD>`:

1. `within_comments`: every changed hunk traces to a comment the approver or the reviewer left.
2. `adds_scope` is false: no file outside the approved diff changed, except where a comment asked for it.
3. `adds_risk` is false: the classifier, run again on the full diff at the new head, hits no new floor and raises no new question.
4. The class at the new head is no higher than `class_at_approval`.

Write the three answers into the approval's `carry` and let the script decide. An approval that does not carry appears in `reapproval_needed`: ask that human once more, showing only the delta.

## Break glass

Only a listed human declares it, during an incident, for one PR. Record `{"active": true, "declared_by": "<human>", "waive": [...]}`. The gate then requires that human's approval at the head and waives only signals POLICY.md § Break glass lists; `tests` and `scope` always run. Every waived signal comes back in `follow_up`: run it after landing and record the result on the issue.

## `gate` mode: a diff outside a run

`gate <PR or base..head>` runs steps 1–8 above for one diff, prints the verdict and then the review report ([review.md](review.md) § Report), lands nothing and sends no message. What the owner should know (a setup gap, a short seat, an inline read) goes in the printed report.

- **Files.** `RUN` is `"$(git rev-parse --path-format=absolute --git-common-dir)/autonomous-pr/gate-<HEAD first 12>"`. The slice name is `pr<n>` for a PR and `range` for a range. Files go in the same subfolders as a run (`RUN/gate/`, `RUN/reviews/`). There is no ledger: the cause of a `not_run` goes in that signal's `source`.
- **Preflight.** Of step 0, take the setup check (print what is `missing`), the policy chain, the runner pool (it decides how `tests` is read) and the tripwire. Leave the default branch state.
- **A range has no PR.** Step 8 saves and prints.
- **A diff with no order.** The ask is the PR's title and linked issue. `scope` is `pass` when every changed file serves that ask, `fail` when the diff carries an unrelated change, and `not_run` for a bare range that states no purpose. A commit message is the author's account of the change, not the owner's ask. The review of a bare range checks defects only and says so in its notes.
