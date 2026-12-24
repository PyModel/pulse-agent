# Self-hosted runners: reading CI as a signal

Read this when any job the `tests` signal depends on runs on a self-hosted runner. Runner operations (versions, queues, stalls, reading a red log) belong to `self-hosted-github-runners`: load it before diagnosing a runner. This file holds what changes in the pipeline.

Self-hosted runners serve private repos. A public repo's CI stays on GitHub-hosted runners, and this file does not apply there.

## What a run proves

On a self-hosted pool a run can end without testing anything. Map each required job on the current head SHA to a signal state:

| The job on the current head | `tests` state |
| --- | --- |
| completed, every step succeeded | `pass` |
| completed with a failing step the change caused | `fail` |
| queued or in progress | `pending` |
| cancelled, superseded by a newer push, or cut by the runner (lost communication, a shutdown signal, a step killed at its timeout mid-download) | `not_run` |
| no matching runner online | `not_run` |
| skipped by a path or branch filter, or ended `neutral` | not a run: it counts neither way, and a head with no other run is `not_run` |
| `action_required`: waiting for someone to approve the run | `not_run` |
| no run exists for the head: nothing triggered one, or the repo has no remote | `not_run`, until § When the pool cannot run the head supplies a result |

Only the first row lets a change land, and only the second sends it back to the worker. `not_run` means re-run or wait; record its cause in the ledger and in the signal's `source` (`runner: <what happened>`, or `no run: <why>`), so the slice carries no blame for the pool. A repo with no GitHub remote has no runs to read: skip the `gh` lookups below.

- Read the run for the current head every time (`gh run list --commit <sha> --json databaseId,workflowName,status,conclusion`). A run id saved earlier may have been cancelled by a later push.
- Name each job's runner from the run itself: `gh api "repos/<owner>/<repo>/actions/runs/<id>/jobs?filter=latest"`, field `runner_name`. A `runs-on` label or a `vars.*` fallback can route a job somewhere else.

Done when every required job on the head SHA has one of the four states, or the head has no run at all, and each `not_run` has a named cause.

## Pace: the pool is the limit

- POLICY.md § Runners gives the pool's slots. Count the PRs waiting on CI; when the count reaches the slots, hold the next dispatch until a run finishes.
- One push per fix round: each push starts a run and supersedes the last one.
- Before waiting on a head, cancel the superseded queued runs on this batch's own branches and read each back as `cancelled`. Runs on any other branch stay as they are.
- After a landing, wait for the default branch's run on the landed SHA to finish before the next landing. A `concurrency` group with `cancel-in-progress` cancels the earlier landing's run, and a cancelled run proves nothing about that landing.

## A stalled pool

A pool that takes no job for about 15 minutes while jobs sit queued is stalled. Mark the waiting slices `held: runner` and tell the owner once: which runs are queued, since when, and the option POLICY.md § Runners names. Workers keep building. Nothing lands on `not_run`.

## When the pool cannot run the head

`tests` passes only from the source the policy names. Where POLICY.md § Runners names a local fallback command and the pool cannot run this head (stalled, offline, or no run can start), run that command in a clean export of the head SHA (`git archive <sha> | tar -x -C "$RUN/export-<HEAD first 12>"`, removed once the result is recorded) and record the signal with `"source": "local fallback"`. Where § Runners says hold, hold.

## Default branch state

The default branch is `green` (every job passed on its head), `red` (a failing step that head caused) or `unknown` (queued, cancelled or cut). `red` starts the repair slice in [steward.md](steward.md). `unknown` holds landings until a run on that head completes: re-run it, and open no repair slice for it.

## A push runs code before any approval

A push starts the workflow the pushed branch carries, on the owner's machines, before the gate has run. So:

- Workflow files, `runs-on` labels, runner setup scripts and anything that changes what a job can reach (secrets, mounts, network) sit outside every order's Change scope by default.
- A slice that must change them is a **runner slice**. Before its first push, the operator shows the owner the diff from the worktree and gets their approval. Record that approval at the pushed SHA; it fills the `policy` seat.
- Any other slice that touches those paths fails the `scope` signal. Report it to the owner at once: the changed workflow has already run on the pool.
- The pipeline relies on the isolation `self-hosted-github-runners` requires: each runner in its own VM, one job per runner, fork pull requests off.
