# Measure outcomes and adjust policy

Review actual outcomes after a batch or over a specified window. Compare them to the baselines in the approved [repository policy](policy.md). Use the last review as the starting point when no window is specified. Schedule recurring work only when authorized.

## Maintain a ledger

Store one JSON object per line in the path named under `## Outcomes`. Use a stable ID and inspect existing entries before appending. Keep sensitive incident details in the appropriate restricted system.

```json
{"id":"O7","date":"2026-12-09","kind":"revert","pr":"131","cause_pr":"118","cause_sha":"1111111111111111111111111111111111111111","revert_sha":"2222222222222222222222222222222222222222","class_at_merge":0,"miss":"classifier","status":"open","action":"Review initialization failures before classifying the next change","issue":"WORK-42"}
```

Use a string `id`, one of the following kinds and `status` set to `open` or `closed`. Always include `class_at_merge` as 0, 1, 2 or `null` for an unmerged change.

| Kind | Evidence |
| --- | --- |
| `incident` | Confirmed user impact traced to a change |
| `user_issue` | Reproduced defect reported by a user |
| `revert` | A revert in the target branch history |
| `fix_forward` | A later change that corrected a regression |
| `landing_check_fail` | A failed post-merge check |
| `blocked_slice` | A change stopped by review limits, an unresolved dependency or an owner decision |

Record the originating PR and its merged SHA. For blocked work, use the affected head and identify the same PR as its cause. Record the full revert SHA when applicable. If attribution remains unknown, record the missing evidence. Keep rows open until corrective action is complete.

## Inspect repository health

```sh
pulse gate setup --repo . --ref origin/main
pulse gate health --repo . --ref origin/main --since "30 days ago" \
  --outcomes policy/outcomes.jsonl
```

Use the actual default ref and ledger path. With `--ref`, Pulse reads both history and the ledger from that revision. To preview a local ledger, omit `--ref`, select `--branch` and supply the working file path. Without `--outcomes`, health has no ledger to inspect.

Set `--since` and `--until` to full timestamps or relative windows. Use the policy's `--max-per-1000` and `--min-merges` values when it defines a rate threshold.

The `tripwire` pauses zero-human decisions when a specified ledger is missing, a class-zero outcome remains open, a revert has no row or the applicable rate exceeds the threshold. Health exits 1 while the tripwire is set. Read `reasons`, address the underlying conditions and recompute on the accepted revision. An outcome from a class-zero change can keep the tripwire set after its revert is recorded.

## Compare results

Report counts and sample sizes alongside rates. The health window counts first-parent commits, including reverts, in `merged`. Read `per_1000`, `revert_shas`, `unrecorded_reverts` and `open_zero_human_outcomes` from the report. A null rate or unevaluated threshold provides no evidence of success.

From the batch records, compute the 95th percentile of review rounds, median time from PR opening to merge, and share of landings by approval class. Report landed, reverted, blocked, open and closed work. Identify any missed baseline and its owner.

## Replay a proposed policy

Replay before changing a policy or after a classification miss. Keep simulated evidence separate from real approval records.

1. Select the original diffs for all classification misses. Use odd outcome IDs to tune the policy and even IDs to measure it. With fewer than ten examples, use all and disclose that there is no holdout.
2. Select recent class-zero PRs without recorded outcomes. Match the size of the first set or use at least ten when available. State the actual count.
3. Repeat [classification](gate.md) on each original diff with the proposed policy. Evaluate the resulting class using simulated passing signals and no approvals. Never reuse replay evidence for a live gate.
4. Measure recall as the fraction of known misses now requiring a human. Measure clean share as the fraction of unaffected examples still at class zero. Compare both to the target. Tune using only the training set.

## Correct the cause

Choose the earliest point that should have caught the issue. For a test gap, add a regression check. For review misses, update the [review brief](review.md). For classification misses, clarify the system description, a floor or a question. For recurring work-order problems, improve the standard. If ordinary changes repeatedly endanger a critical component, isolate it before relaxing a floor. Record `none` when no correction applies and explain why.

Treat ledger and policy edits as policy changes requiring review. Include replay results with any proposed relaxation. Save a retrospective with the window, counts, missed targets, tripwire reasons, affected outcome IDs, actions and owners. Publish it only to an authorized destination.
