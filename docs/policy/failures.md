# Recover from an interrupted operation

Record the failing command, candidate SHA, step, redacted error, attempted actions and current state. Preserve local edits. Continue unaffected work while a change waits for a decision.

## Classify the result

| Result | Next action |
| --- | --- |
| Invalid input | Correct the named field, option, path or revision. Repeat only the affected read. |
| Temporary provider or quota failure | Honor the provider's minimum delay and the existing deadline. Recheck the same target. |
| Unknown write outcome | Inspect the affected state before considering another write. |
| Failed test, blocking finding or conflict | Inspect the exact failing step or diff. Reproduce and correct the cause on a new candidate. |
| Interrupted job or unavailable runner | Record the missing evidence. Use [the runner procedure](runners.md). |
| Missing authority or credential | Stop the affected operation. Identify who can grant access and the smallest action needed. |
| Malformed report or internal fault | Preserve a sanitized reproduction. Withhold the verdict until the tool returns valid evidence. |

A `pulse pr` exit of 2 can indicate an input, provider, deadline or repair error. Read the error message before acting. A local candidate or unresolved gate can return 1 without a tool failure.

## Reconcile uncertain effects

Before a write, record its target and intent in the [batch record](README.md). Store its observed result immediately afterwards. If execution stops between those entries, treat the outcome as unknown.

| Interrupted operation | Verify before proceeding |
| --- | --- |
| Local repair | Check `git status --short`, `git diff` and the current head. Preserve any candidate. Never replay a fixer on an uncertain result. |
| Push | Compare `git ls-remote origin refs/heads/BRANCH` with the intended SHA. |
| Open a PR | Check all PR states for the exact head repository, branch and base. Reuse a matching PR. |
| Merge | Inspect the PR state, merge commit and any queue entry. |
| Worker dispatch | Check active and queued work, then inspect the owned worktree and its commits. |
| Create a worktree | Check `git worktree list` for the path and branch. |
| Update a tracker or PR | Look for the exact item, change ID, head SHA and expected content. |
| Append an outcome | Search for the outcome ID and revert SHA in the ledger. |

Record a confirmed success. Resume a partial operation at its first incomplete step. If the effect remains uncertain, hold that operation. Even a confirmed absence still requires authority to write.

## Bound recovery

Keep automatic PR monitoring inside `--wait`. The monitor uses fresh reads after transient provider failures. It never retries a failed test to obtain a pass. A failed post-edit read cannot replay the edit.

For manual recovery outside that wait, use the repository's budgets. A conservative starting policy permits three attempts for a transient read, with 30 seconds and then two minutes between attempts. Respect any longer provider delay. After two identical failures, obtain new evidence before another attempt.

Use one independent replacement reviewer if a review stops on quota. Keep the signal incomplete if the replacement cannot finish. After [two unsuccessful fix rounds](review.md), record a blocked item. Escalate a stalled runner pool once. Keep these review budgets separate from the single edit permitted by each PR repair.

Report each remaining blocker with the affected PR, exact SHA, recovery history, next action and owner. A reset, force push, checked-out worktree removal or change to required checks needs separate authority.
