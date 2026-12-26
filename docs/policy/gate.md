# Evaluate a change at one commit

A classifier answers the policy questions. Pulse computes a verdict from those answers, the observed signals and the approvals. The gate does not classify a diff or discover the required checks on its own.

## Pin the proposed change

For a PR, read the current base branch, head SHA and draft state. Refresh the repository refs if authorized. Confirm the local objects match the remote observations. Stop on a draft or an unexpected head. For a commit range, resolve both endpoints locally.

Run the following in Bash from the repository root. Replace the refs with the actual target, source and trusted default branch.

```bash
set -euo pipefail
BASE_REF=origin/main
HEAD_SHA=$(git rev-parse --verify HEAD)
BASE_SHA=$(git merge-base "$BASE_REF" "$HEAD_SHA")
POLICY_REF=$(git rev-parse --verify "origin/main^{commit}")
git diff --no-renames --name-only -z "$BASE_SHA" "$HEAD_SHA" |
  pulse gate policy-chain --root . --ref "$POLICY_REF" -z
```

Use the merge base for the diff. Using a moving branch tip can attribute unrelated changes to the PR. Listing both sides of a rename preserves the rules for the previous directory. Check the pipeline exit status before using its output.

Read each policy file with `git show "$POLICY_REF:$path"`. Follow the [combination rules](policy.md). Investigate each uncovered path. Use the policy from the trusted ref even when the PR edits that policy.

## Collect the input

1. Give the classifier the system description, floors, applicable questions, original request and both SHAs. Keep the worker's report and review out of the brief. Classify each floor and question. Cite a changed line for a hit and describe what was checked for a miss. Treat uncertainty as a hit.
2. Run [health](outer-loop.md) on the trusted revision with the policy's ledger and thresholds. Copy the actual `tripwire`. If setup or health fails to produce a valid report, keep the assessment incomplete.
3. Record all required checks at the exact head. Use [runner evidence](runners.md) for tests and the [review report](review.md) for open findings. Run the security check the policy names. Compare the full diff against the agreed scope.
4. Start from the [example input](../../examples/gate-input.example.json). Save the completed evidence outside the PR checkout. Keep each classifier response, the review and the gate output with the matching head.

For a PR without a worker order, use the original request and linked issue to define scope. For a bare range, set `pr` to `null` and `draft` to `false`. Without a stated purpose, mark `scope` as `not_run` and limit review to defects.

| Input | Meaning |
| --- | --- |
| `repo`, `pr`, `head_sha`, `draft` | Supply the exact `owner/name`, numeric PR number, full lowercase 40-hex SHA and draft flag for live use. |
| `policy_files`, `humans`, `tripwire` | Include the policy paths, distinct human handles and the health result. No applicable policy or a set tripwire requires at least one human. |
| `floors` | Include all seven [built-in kinds](policy.md) and added kinds. Give each a class of 1 or 2, a Boolean `hit` and a reason in `why`. |
| `classifiers` | Include `risk`, `architecture`, `decisions` and local questions. Supply `needs_human` and `why`. Set `humans` to 2 only when policy requires it. |
| `signals` | Record `tests`, `review`, `security` and `scope`. Use `pass`, `fail`, `pending` or `not_run`. A pass needs `sha`. A review also needs `open_must_fix`. Identify inline reads and missing evidence in `source`. |
| `extra_signals`, `short_seat_signals` | List additional required signals and those that compensate for unavailable human seats. The latter default to `second_review`. |
| `approvals` | Record `human` and `sha` for each approval. Use only the policy's named people. Retain the actual source of each approval. |
| `break_glass`, `waivable_signals` | Use only for an authorized incident exception. |

## Run and interpret the verdict

```sh
pulse gate decide "$EVIDENCE"
pulse gate decide "$EVIDENCE" --verify-pr --repo .
```

The first command runs offline. The second reads the PR number from the evidence and checks GitHub's head, draft state and counted review approvals. Supply `repo` in the evidence to select the GitHub repository explicitly. Use `pulse gate -` to read JSON from stdin.

Exit 0 means `may_land` is true for the supplied evidence. Exit 1 means the verdict blocks landing. Exit 2 indicates invalid input or an operational error. Preserve the report and address `blocked_by` before evaluating again.

| Verdict | Conditions in addition to passing signals |
| --- | --- |
| `0_HUMAN` | The policy requires no human seat. |
| `1_HUMAN` | One listed human approved. |
| `2_HUMAN` | Two distinct listed humans approved. With one listed person, that person must approve and the short-seat signals must pass. |

The highest applicable class wins. Review `signals_required` for added checks and `seats_short` for unavailable humans. Record `second_review` as `not_run` if the independent reviewer is unavailable. A worker, model or bot cannot fill a seat. Show `reasons`, `inline_reads` and any `session_approvals` with the verdict.

Ask for missing decisions together. For each PR include the link, exact SHA, change summary, reasons, signal states and recommended decision. Record requested changes precisely. The gate result cannot replace repository protections or grant merge authority.

## Earlier approvals and incident exceptions

The offline gate can assess an approval given on an earlier SHA. Review the delta and record `class_at_approval` plus these `carry` flags.

- `within_comments` must be true. Each changed hunk must address an existing review request.
- `adds_scope` must be false. Each change must remain within the approved work.
- `adds_risk` must be false. Repeat classification on the full diff.

The new class must also be at or below the approved class. Use `reapproval_needed` to identify people who need to review the delta. For explicit written approval in the current session, use `"via": "session"`. GitHub cannot verify that source.

During an incident, a listed human may authorize a specific exception under repository policy. Record `active`, `declared_by` and `waive` inside `break_glass`. Include the permitted names in `waivable_signals`. The declaring human must approve. Tests and scope cannot be waived. Record each outstanding check in `follow_up`.

**Live PR readiness is stricter.** [`pulse pr --gate`](steward.md) rejects stale approvals, session approvals and waived signals. Collect fresh evidence for the current head. Keep any incident decision and its remaining work explicit.
