# Pulse Agent

Pulse runs local verification jobs, investigates failed GitHub checks and evaluates PR readiness. Use [one agent skill](skills/pulse/SKILL.md) for the complete workflow.

## Build from source

Use a Git checkout, Node 24+, pnpm 12, Bun, Python 3, Git and Bash on a POSIX host. GitHub reads require an authenticated GitHub CLI. A local repair also requires Codex or Claude Code.

```sh
bun install --frozen-lockfile
bun run setup:pr
bun run build
bun dist/cli.js --help
bun run verify
```

Use the absolute path to the built CLI from the target checkout. The examples below use the installed command name.

## Check a PR

```sh
pulse pr owner/repository 123
pulse pr owner/repository 123 --wait 900 --gate /trusted/123.json
```

The first command reads GitHub. It reports failed checks, review blockers or missing policy evidence. A green check list alone returns `gate_required`. The second command waits up to 900 seconds. Add `--subscription ID` to wake on an existing GitHub event subscription. Pulse never creates or deletes subscriptions.

Use the [gate input example](vendor/autonomous-pr/assets/gate-input.example.json) as a schema. Add `"repo": "owner/repository"`. Replace every example value with observed evidence. Follow [the gate procedure](vendor/autonomous-pr/references/gate.md). Keep the input outside the PR checkout. Pulse trusts the operator to supply accurate policy and signal observations. It verifies the target, draft state and counted GitHub approvals. It rejects waived signals and stale or session approvals. It checks GitHub again before reporting readiness.

| PR exit | Meaning |
| --- | --- |
| 0 | Two green observations at one head with a passing gate between them |
| 1 | Pending, blocked, stale, failed, missing gate, changed evidence, or local work awaiting remote verification |
| 2 | Invalid input, missing capability, provider failure, expired deadline or repair error |
| 129, 130, 143 | Interrupted by HUP, INT or TERM |

## Reproduce and repair

Inspect the workflow and its scripts first. Only run trusted commands in an isolated, clean checkout at the PR head. The checkout's `origin` must match the PR repository on github.com over HTTPS or SSH. A fork origin will fail this check. Local commands run with your account's permissions.

```sh
pulse pr owner/repository 123 --fix codex --check "unit" --job ci.yml:unit --files src/parser.ts
```

Map a failed remote check to one local workflow job. Pulse requires a local failure before calling the fixer. It allows one edit attempt and reruns the same commands. A passing rerun produces `local_candidate` and exit 1. Inspect the diff and run the complete required checks. Publish only with authority. Collect new gate evidence for the resulting SHA. The PR command never commits, pushes, posts, resolves or merges.

The file list checks tracked changes after editing. It does not sandbox the model or job. Failed edits stay available for inspection. Supply a disposable checkout for work that must stay separate.

## Local CI

```sh
pulse doctor --output json
pulse run --jobs lint,test --max-attempts 1 --output json
pulse run codex --jobs test --max-attempts 2 --output json
pulse run --watch --jobs test
pulse history --output json
pulse gate /trusted/123.json
```

One attempt means verification only. More attempts enable editing. Every edit invalidates previous local passes. Watch mode requires `--watch-fix` to edit. The offline gate evaluates supplied input only. It cannot certify a live PR.

See [migration and coverage](docs/consolidation.md) for changed defaults, supported jobs, limitations and rollback. All three components use MIT licenses. Retain [Pulse](LICENSE), [Shepherd](vendor/pr-shepherd/LICENSE) and [Autonomous PR](vendor/autonomous-pr/LICENSE) notices.
