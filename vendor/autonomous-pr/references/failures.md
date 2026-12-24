# When a step fails: classify, check state, then retry, hold or ask

A pipeline that lands changes without a human has to fail safely. Three rules carry that:

- **Fail closed.** A step that did not finish counts against landing. A missing answer is never read as a yes.
- **Check before repeating.** A call that timed out may have worked. Read the state it would have changed, then decide.
- **One slice at a time.** A failed slice is marked and left; every other slice keeps moving.

## 1. Classify the failure

Name the class before acting. The class decides the action.

| Class | Looks like | Action |
| --- | --- | --- |
| **input** | a script exits 2; a command rejects its arguments; a file or SHA is wrong | Repair the input the error names and run again. This spends no retry |
| **transient** | network error, HTTP 5xx or 429, a rate limit, a runner cut, a lane timeout, a model quota stop | § 2 Retry |
| **unknown outcome** | a state-changing call timed out or lost its connection: push, PR create, merge, worker dispatch, tracker write | § 3 Check state first |
| **real** | a test fails on the head, the review blocks, a merge conflict, the landing check fails | This is a result. It goes through the loop: fix round, steward, or an outcome row |
| **authority** | permission denied, a protected branch, a merge hook that refuses, a missing credential, a gate in the owner's instructions | Stop that slice and ask the owner (§ 5). Find no other route to the same effect |
| **fault** | `gate.py` exits 3, a traceback, output that is not the documented JSON | Land nothing on it. Keep the input file, report the fault with it, and carry on with slices that do not need that output |

An absence this skill already has a rule for (no remote, no PR, no tracker, no second model family) is not a failure: follow that rule and note it. A red check is `real` only after its log shows a failing step the change caused. On self-hosted runners, [runners.md](runners.md) § What a run proves decides between `real` and `transient`.

## 2. Retry a transient failure

- At most **three attempts** per operation: wait 30 seconds, then 2 minutes, then stop. When the service states its own wait (`Retry-After`, a rate-limit reset time, a quota reset), wait that long.
- A read (list, view, status, log) repeats as it is.
- A write repeats only after § 3 shows the earlier attempt changed nothing.
- The same failure twice with the same evidence means the diagnosis is wrong. Gather new evidence (the log, a smaller reproduction, the service's status) before the third attempt.
- After the third attempt, the slice is `held: <cause>` and the failure goes to the owner in the batch message.
- A retry repeats the same operation. It never loosens one: every hook, test, check and required signal runs as it did.

## 3. Check state before repeating a write

| Operation | Read first | It already happened when |
| --- | --- | --- |
| push | `git ls-remote origin refs/heads/<branch>` | the remote SHA equals the local head |
| open a PR | `gh pr list --head <branch> --state all --json number,state` | a PR exists for the branch |
| merge | `gh pr view <n> --json state,mergeCommit` | `state` is `MERGED` |
| dispatch a worker | the lane's run state, then the worktree's `git status` and `git log` (`agy-delegation-queue-discipline`) | a run is queued or running, or the worktree holds its commits |
| add a worktree | `git worktree list` | the path is listed |
| write a tracker issue or comment | search the tracker for the slice id | it exists |
| write `## Gate` in a PR body | `gh pr view <n> --json body` | the block names the current head |
| append an outcome row | search the ledger for the `id` or `revert_sha` | the row is there |

When the read shows it happened, record the result and move on. When it shows a partial effect (a branch pushed with no PR, a worker that committed half the slice), continue from that point: resume the same worker session with what remains.

## 4. The ledger makes a crash recoverable

Before each state-changing step, set the slice's `step` and `intent` (the operation about to run). After it, set `result` (the SHA, the PR number, the run id). On re-entry, a row whose `intent` has no `result` is an unknown outcome: take it through § 3 before anything else.

## 5. Stop and ask

Finish every slice that does not depend on the answer, then ask once, in one message, with a recommended answer for each item:

- any `authority` failure;
- a transient failure that outlasted three attempts;
- a default branch that is red with no change to blame;
- a slice past its fix-round budget ([review.md](review.md));
- a recovery that would need a reset, a force-push, a deleted branch or worktree with unlanded work, or a skipped check. These wait for the owner, whatever else is blocked.

## 6. Budgets

| What | Limit | Then |
| --- | --- | --- |
| attempts at one transient operation | 3 | hold the slice, ask |
| fix rounds per slice | 2 | `blocked_slice` outcome, re-slice or ask |
| re-briefs of a reviewer that stopped on a quota or limit | 1, on another model family | `review` stays `not_run`; hold |
| steward attempts at one failing check | 2 | hand back with the named blocker |
| wait on a stalled runner pool | about 15 minutes | hold, tell the owner once |

## 7. Report every failure

The final report lists each failure with: the slice and step; the error line, quoted, with any token or secret removed; its class; the attempts made; the state now (`held`, `blocked`, recovered); and the next action with its owner. A held slice is reported as held. Only a slice GitHub shows as `MERGED` with a passed landing check is reported as landed.
