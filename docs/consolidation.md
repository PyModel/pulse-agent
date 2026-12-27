# Pulse Agent operations

Use the [Pulse Agent skill](../skills/pulse/SKILL.md) for the full workflow. Install and build once at the [repository root](../README.md#get-started). Keep the installed package together.

## Choose a command

| Task | Command | Behavior |
| --- | --- | --- |
| Local CI and repair | `pulse run` | Select local jobs, reproduce failures and rerun the same checks after each repair. |
| PR readiness | `pulse pr OWNER/REPO NUMBER` | Read checks, reviews and merge rules in an isolated process. Optional repair stays in your checkout. |
| PR upkeep | `pulse steward OWNER/REPO` | Fix checks, conflicts and review comments on open PRs, and [push the fixes](steward.md). Never approve or merge. |
| Approval evidence | `pulse gate FILE` | Evaluate a [policy](policy/README.md) offline. Add `--gate FILE` to `pulse pr` to check current GitHub evidence. |
| Advanced operations | `pulse engine --help` | Inspect [commands](../packages/pr-engine/docs/cli-usage.md) for stacks, reviews, queues and journals. |
| MCP | `pulse mcp` | Expose the Pulse tools with explicit filesystem roots and access controls. |

The [advanced engine](../packages/pr-engine/docs/README.md) can execute local classification rules and change GitHub state. `pulse engine mcp` exposes those operations separately. Use only a trusted checkout with explicit authority. A successful readiness check grants no write permissions. Keep one active loop per PR.

Application code can import `@pymodel/pulse-agent/engine`, `@pymodel/pulse-agent/engine/mcp`, `@pymodel/pulse-agent/engine/journal` and `@pymodel/pulse-agent/engine/classify`. See the [API reference](../packages/pr-engine/docs/api.md). Existing configuration, protocol identifiers, comment markers and watch state remain compatible. Remove any old launcher override to use `pulse engine` by default.

## Prepare a checkout

1. Build and verify using [the development instructions](../CONTRIBUTING.md). Use a separate checkout for each active repair.
2. Review `.pulse.yml`. The default local run allows three runs per job. Pass `--max-attempts 1` for verification alone. Watch mode uses verification only unless you add `--watch-fix`. The default idle window is 30 seconds. Terminal output is plain text on every runtime. The interactive OpenTUI view and its Bun dependency were removed. Use `--output ndjson` for live structured events.
3. Replace any reliance on automatic Git writes. The config key `push` no longer grants authority. Local `pulse run` needs explicit `--commit` or `--push` and `--fix-path` with exact paths for delivery. Ignore `.pulse/` and `.pulse.lock` in the target repository before using delivery. Use a clean branch and check its upstream and push destination. Never retry a disputed write without first reading the remote state.
4. Use explicit trusted job selectors for predictable local coverage. Prefixes match segments separated by `:`, `-` or `_`. Every requested selector needs a runnable match. Protected job names remain excluded. An empty run, failed classifier or unsupported selected command cannot pass.
5. Rebuild approval evidence from the trusted policy for the current head. Keep the JSON outside the checkout. Never carry a prior session, waiver or approval forward. Use the exact repository spelling in the gate input. The offline gate alone has no remote effect.

## Unattended monitoring

The CLI and MCP share one monitor. It fixes the GitHub host and required checks for the invocation. MCP retains its allowed file roots and cannot request repair. The CLI adds the selected repair check to the required set.

1. Pin the reviewed head with `--expect-head SHA`. Repeat `--require-check NAME` for each expected job. Use exact names, including spaces. The MCP tool `pulse_pr_status` accepts the same policy through `expected_head` and `required_checks`.
2. Require a successful result for each required check. GitHub can accept skipped or neutral checks. Pulse withholds readiness in those cases. It also blocks queued PRs, conflicting or stale targets, unknown review evidence and incomplete approval identities. The latest-review query covers up to 100 reviewers. Pulse reports truncation and withholds readiness.
3. Read the final snapshot. A different target returns `stale`. Different check or status IDs, approvals, resolved threads, minimized comment IDs, or merge requirements during confirmation return `changed` if both reads are otherwise green. Rebuild the gate from current evidence. Inspect `snapshot.evidence.resolvedThreads` for resolved thread IDs, comment IDs and outdated flags, and `snapshot.evidence.minimizedCommentIds` for already-minimized PR comment IDs. These settled items remain visible without blocking every poll. Unresolved threads and visible comments still block readiness.
4. For an eligible failure, use one trusted workflow filename and exact job ID. The tracked workflow and source files must be regular files with normal index flags. A local failure triggers a fresh read before any edit. A different job, run or attempt stops repair. A successful repair produces a local candidate. Inspect the diff and verify the full change before separate authorized delivery.
5. Preserve the intended SHA and prior result across process restarts. Pulse keeps the wait state in memory. Start a new invocation only after checking the checkout, remote head and any prior delivery. Do not automatically replay an uncertain edit.

### Result validation

Use `PrOutputSchema.parse` or `safeParse` to validate a version 1 response. The schema now selects the contract by `status`. A bare `ready` label fails validation. Readiness requires the final green snapshot and a verified, passing gate for its PR and head. A stale result identifies the expected head and retains the original target after a prior observation.

A `local_candidate` identifies the edited files. A `not_reproduced` result has an empty file list. If the post-repair read fails, the result keeps the original head, file list and redacted error with `verification: "unavailable"`. Inspect the checkout before taking another action.

### CI configuration

The hosted `Verify` job runs on PRs, merge groups and pushes to `main`. Only newer runs of the same PR can cancel earlier work. Keep the full check on every candidate. Use [merge group events](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue) and [pinned actions with minimum permissions](https://docs.github.com/en/actions/reference/security/secure-use). Configure the required check and expected GitHub App in repository rules. The workflow alone cannot enforce those rules. Use `npm run verify` to reproduce this project's full suite locally.

See GitHub's [required status check rules](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks), [rate limits](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api) and [event listener manual](https://cli.github.com/manual/gh_event_listen). GitHub CLI event subscriptions are a public preview on github.com. They expire after 24 hours and do not replay missed events.

## Failure and cleanup rules

- Run only trusted commands. The local interpreter runs Bash with `-eo pipefail` in the checkout. Each GitHub step gets a new shell. Supported GitLab and Bitbucket scripts run in one shell per job. Pulse cannot emulate the runner image, workflow triggers, service environment, inherited shell state or arbitrary third-party actions. Use project-native verification for complex jobs. GitHub jobs with conditional commands, matrix setup or unsupported actions need separate verification. GitLab and Bitbucket support local script subsets only.
- A zero wait performs a single evaluation. Positive waits use a monotonic deadline of at most 86,400 seconds, including confirmation. Polling starts at five seconds and doubles to a nominal 60 seconds with 10% jitter. A provider delay overrides polling. A rate limit without timing information starts a one-minute wait. Repeated throttling backs off exponentially for up to five retries. Events only wake a fresh read. The first head, base branch, recorded base, live base tip and head repository must stay fixed.
- PR subprocess reads have a 60-second limit. Repair leaves the wait loop and has separate limits of 300 seconds per local job and 600 seconds per fixer invocation. An uncertain post-edit read cannot replay the edit. Preserve the diff if validation fails. Never count a local repair as remote success.
- Local runs and PR repair share `.pulse/.pulse.lock` in the checkout. On interruption, stop the owned process group and release only the owned lock. If ownership is uncertain, inspect the owner, process and file identity before recovery. Age alone cannot authorize deletion. Preserve user files, partial edits and evidence. Treat a cleanup error as a failure.
- ACP agents and `pulse pr --fix` edit a temporary Git worktree that mirrors staged and unstaged changes, without untracked files. Pulse copies back only the files the agent changed, byte for byte, after confirming that the checkout has not moved. The copy is all or nothing, and an interrupt before it leaves the checkout untouched. If a failed copy cannot be undone, the originals stay in a `.pulse-apply-*` directory at the repository root. Pulse refuses edits to files whose checkout differs from the content the agent saw, such as Git LFS objects. An ACP turn counts as complete only when it stops with `end_turn`.
- After a crash, inspect Git status, the recorded head and local state before a fresh run. No cleanup guarantee covers a hard kill, power loss or processes that leave the owned group. Watch snapshots use filesystem metadata. Log redaction is best effort. Keep sensitive data out of workflow commands, agent inputs and output.
- A ready result describes the observed instant. Recheck the exact head, outstanding feedback, required checks and authorization immediately before any separate landing action.

## Verification

Run `npm run verify` from a prepared source checkout. The suite includes deterministic two-observation scenarios, cancellation of 1,000 real process trees and temporary Git checkouts with simulated provider and editor responses. It checks package contents, CLI dispatch, PR scenarios and the native TypeScript gate against frozen cross-differential parity vectors. Live credentials and write permissions require separate verification.
