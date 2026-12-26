# Operating the consolidated agent

Use the [Pulse skill](../skills/pulse/SKILL.md) as the entry point. Its instructions cover investigation, review, authorized delivery and follow-up. The [CLI](../README.md) runs the repeatable checks. Keep the package together so the CLI can locate both engines.

## What moved

| Source and capability | Current route | Evidence and boundary |
| --- | --- | --- |
| Pulse 0.1.0 local CI, filtering, universal CLI agent drivers, MCP server | `pulse run`, `doctor`, `generate`, `history`, `integrate`, `mcp`, `run --watch` | Built-in presets (`claude`, `codex`, `pi`, `opencode`, `omp`, `gemini`) and custom CLI drivers via `.pulse.yml` or `--agent-cmd`. Source tests cover parsing, classification, job execution, edits, history, locks, MCP containment and local Git. Local results apply only to the selected commands. |
| PR Shepherd 3.4.1 checks and reviews | `pulse pr OWNER/REPO NUMBER` calls the read-only status API | The embedded engine handles GitHub pagination and classification. Pulse validates identity, checks, review blockers and merge requirements. |
| Shepherd waiting, queue, stacks and transports | Use `--wait SECONDS` for a single PR. Supply an existing subscription with `--subscription ID`. | The underlying CLI, plugins and MCP implementation remain in the source tree. Pulse does not submit queue entries, modify stacks or post replies. |
| Autonomous PR 1.0.0 coordination, independent review, failure rules and policy | Follow the skill and [reference procedures](../vendor/autonomous-pr/references/). Use `pulse gate FILE` offline or `pulse pr OWNER/REPO NUMBER --gate FILE` for the live gate. | Native TypeScript gate engine (`src/pr/gate-engine.ts`, `src/pr/gate-repo.ts`) with full parity against the upstream Python reference (`vendor/autonomous-pr/scripts/gate.py`) and zero runtime Python dependency. Live mode additionally requires matching repository, PR, SHA and verified GitHub approvals. The operator supplies trustworthy policy and signal data. |
| Repairs and issue resolution | Use the exact check, workflow job and source paths with `pulse pr ... --fix`. Investigate unmatched checks and review-only defects through the skill. | Inspect the failure and diff. Reproduce and verify the cause. A successful edit still requires full checks and new remote evidence. Reply or resolve only with permission. |

The [Shepherd case catalog](../vendor/pr-shepherd/docs/handled-cases.md) contains 82 rows across reviews, CI, merge and queue, stacks, and transport. Keep its upstream fixtures and test suite with the engine. The catalog includes actions outside the Pulse CLI. Its presence alone cannot establish live parity.

For advanced operations inspect `node vendor/pr-shepherd/bin/index.mjs --help` and `python3 vendor/autonomous-pr/scripts/gate.py --help` from the package root. Direct engine commands have their own behavior and can bypass Pulse checks. Check authority before any mutation. Do not run a second autonomous loop on the same PR.

## Migration

1. Build and verify using [the development instructions](../CONTRIBUTING.md). Use a separate checkout for each active repair. Keep prior tools and records intact.
2. Review `.pulse.yml`. The default local run allows three runs per job. Pass `--max-attempts 1` for verification alone. Watch mode uses verification only unless you add `--watch-fix`. The default idle window is 30 seconds.
3. Replace any reliance on automatic Git writes. The config key `push` no longer grants authority. Local `pulse run` needs explicit `--commit` or `--push` and `--fix-path` with exact paths for delivery. Ignore `.pulse/` and `.pulse.lock` in the target repository before using delivery. Use a clean branch and check its upstream and push destination. Never retry a disputed write without first reading the remote state.
4. Use explicit trusted job selectors for predictable local coverage. Prefixes match segments separated by `:`, `-` or `_`. Every requested selector needs a runnable match. Protected job names remain excluded. An empty run, failed classifier or unsupported selected command cannot pass.
5. Rebuild approval evidence from the trusted policy for the current head. Keep the JSON outside the checkout. Never carry a prior session, waiver or approval forward. Use the exact repository spelling in the gate input. The offline gate alone has no remote effect.

## Unattended monitoring

The CLI and MCP share one monitor. It fixes the GitHub host and required checks for the invocation. MCP retains its allowed file roots and cannot request repair. The CLI adds the selected repair check to the required set.

1. Pin the reviewed head with `--expect-head SHA`. Repeat `--require-check NAME` for each expected job. Use exact names, including spaces. The MCP tool `pulse_pr_status` accepts the same policy through `expected_head` and `required_checks`.
2. Require a successful result for each required check. GitHub can accept skipped or neutral checks. Pulse withholds readiness in those cases. It also blocks queued PRs, conflicting or stale targets, unknown review evidence and incomplete approval identities. The latest-review query covers up to 100 reviewers. Pulse reports truncation and withholds readiness.
3. Read the final snapshot. A different target returns `stale`. Different check or status IDs, approvals or merge requirements during confirmation return `changed` if both reads are otherwise green. Rebuild the gate from current evidence. Inspect `snapshot.evidence.resolvedThreads` for resolved thread IDs, comment IDs and outdated flags. These threads remain visible without blocking every poll. Unresolved threads still block readiness.
4. For an eligible failure, use one trusted workflow filename and exact job ID. The tracked workflow and source files must be regular files with normal index flags. A local failure triggers a fresh read before any edit. A different job, run or attempt stops repair. A successful repair produces a local candidate. Inspect the diff and verify the full change before separate authorized delivery.
5. Preserve the intended SHA and prior result across process restarts. Pulse keeps the wait state in memory. Start a new invocation only after checking the checkout, remote head and any prior delivery. Do not automatically replay an uncertain edit.

### Result validation

Use `PrOutputSchema.parse` or `safeParse` to validate a version 1 response. The schema now selects the contract by `status`. A bare `ready` label fails validation. Readiness requires the final green snapshot and a verified, passing gate for its PR and head. A stale result identifies the expected head and retains the original target after a prior observation.

A `local_candidate` identifies the edited files. A `not_reproduced` result has an empty file list. If the post-repair read fails, the result keeps the original head, file list and redacted error with `verification: "unavailable"`. Inspect the checkout before taking another action.

### CI configuration

The hosted `Verify` job runs on PRs, merge groups and pushes to `main`. Only newer runs of the same PR can cancel earlier work. Keep the full check on every candidate. Use [merge group events](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue) and [pinned actions with minimum permissions](https://docs.github.com/en/actions/reference/security/secure-use). Configure the required check and expected GitHub App in repository rules. The workflow alone cannot enforce those rules. Use `bun run verify` to reproduce this project's full suite because the local job interpreter does not emulate setup actions.

See GitHub's [required status check rules](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks), [rate limits](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api) and [event listener manual](https://cli.github.com/manual/gh_event_listen). GitHub CLI event subscriptions are a public preview on github.com. They expire after 24 hours and do not replay missed events.

## Failure and cleanup rules

- Run only trusted commands. The local interpreter runs Bash with `-eo pipefail` in the checkout. Each GitHub step gets a new shell. Supported GitLab and Bitbucket scripts run in one shell per job. Pulse cannot emulate the runner image, workflow triggers, service environment, inherited shell state or arbitrary third-party actions. Use project-native verification for complex jobs. GitHub jobs with conditional commands, matrix setup or unsupported actions need separate verification. GitLab and Bitbucket support local script subsets only.
- A zero wait performs a single evaluation. Positive waits use a monotonic deadline of at most 86,400 seconds, including confirmation. Polling starts at five seconds and doubles to a nominal 60 seconds with 10% jitter. A provider delay overrides polling. A rate limit without timing information starts a one-minute wait. Repeated throttling backs off exponentially for up to five retries. Events only wake a fresh read. The first head, base branch, recorded base, live base tip and head repository must stay fixed.
- PR subprocess reads have a 60-second limit. Repair leaves the wait loop and has separate limits of 300 seconds per local job and 600 seconds per fixer invocation. An uncertain post-edit read cannot replay the edit. Preserve the diff if validation fails. Never count a local repair as remote success.
- Local runs and PR repair share `.pulse/.pulse.lock` in the checkout. On interruption, stop the owned process group and release only the owned lock. If ownership is uncertain, inspect the owner, process and file identity before recovery. Age alone cannot authorize deletion. Preserve user files, partial edits and evidence. Treat a cleanup error as a failure.
- After a crash, inspect Git status, the recorded head and local state before a fresh run. No cleanup guarantee covers a hard kill, power loss or processes that leave the owned group. Watch snapshots use filesystem metadata. Log redaction is best effort. Keep sensitive data out of workflow commands, agent inputs and output.
- A ready result describes the observed instant. Recheck the exact head, outstanding feedback, required checks and authorization immediately before any separate landing action.

## Reproduction and rollback

Run `bun run verify` from a prepared source checkout. The suite includes 10,000 deterministic two-observation scenarios, cancellation of 1,000 real process trees, and a temporary Git checkout with a simulated provider and editor. It also builds the package, checks its file list and runs both upstream suites. These tests cannot certify an actual repository, model output or live permissions.

To roll back, stop the active watch and preserve any uncommitted work. Build the original Pulse snapshot at `60ee2a114eb67db686fd95406220b5d71cc60409` in a separate checkout. Point the caller to that build and the original tool directories. Review the older Git defaults before running it. No schema migration or remote reversal is required to switch the local CLI. Inspect any prior external writes separately.
