# Worker order

One file per slice, saved as `RUN/orders/<slice>.md` and sent to the worker whole. The worker knows nothing else about the batch, so the order must stand alone. Replace every `<…>`.

```markdown
# Order <slice id>: <title>

## Ask
The owner's words, unedited:
> <the part of the ask this slice serves>

## Slice
<The one observable behaviour this slice delivers, and how someone would see it working.>
Issue: <tracker id>

## Start
- Repo: <path>
- Commit: <40-hex SHA>
- Branch: <type>/<slug>, created from that commit
- Worktree: <path under the batch parent>

## Scope
- Change: <the files or directories this slice owns>
- Leave as found: everything else, including workflow files and runner setup. These belong to other open slices: <paths>
- If the work needs a file outside Change, stop and report which file and why. The operator re-slices.

## Load
- The repo's `CLAUDE.md` / `AGENTS.md`
- Skills: <names>

## Proof
All four, before the PR opens:
1. **Red:** a test that fails on the Start commit for the reason this slice exists. Paste the command and the failing output. For a change no test can express, use the smallest check that fails before and passes after.
2. **Green:** that test and every test file you touched pass on your head. Paste the command and its result line.
3. The repo's checks for the touched area: <commands> (prefer `pr-pilot local-ci --fail-fast`, plus `pr-pilot harden` if any workflow file is in Change).
4. `git status --short` prints nothing, and `git diff --name-only <Start commit> HEAD` lists only paths under Change.

## Deliver
- Commit on the branch, push it, and open one PR, ready for review, with the body the `pr` skill describes: the Red and Green output, and the issue id.
- Report: the PR URL, the head SHA, each command you ran with its result, and anything you could not verify.
- Review, gate and merge belong to other roles: hand the PR over at this point.
```

The operator checks an order before sending it: the Commit line is the output of `git rev-parse` from the command that wrote the file, the Change paths appear in no other open order, and the Proof commands exist in the repo. On self-hosted runners, an order whose Change includes a workflow file or runner setup is a runner slice: tell the worker to stop before pushing, and follow [runners.md](runners.md) § A push runs code before any approval.
