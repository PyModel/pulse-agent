# Pulse Agent

Pulse runs local verification jobs, investigates failed GitHub checks and evaluates PR readiness. Any CLI coding agent can drive it through versioned JSON/NDJSON CLI output, the stdio MCP server (`pulse mcp`), or the self-contained [agent skill](skills/pulse/SKILL.md).

## Build from source

**Runtime prerequisites**: **Node 24+** (or Bun for interactive OpenTUI mode), Git and Bash on a POSIX host. Zero runtime Python dependency. GitHub reads require an authenticated `gh` CLI.

**Build and verification prerequisites**: Bun (workspace scripts and `tsup`), `pnpm` (builds `vendor/pr-shepherd`), and Python 3 (runs the upstream `vendor/autonomous-pr/tests/test_gate.py` parity check inside `bun run verify`).

```sh
bun install --frozen-lockfile
bun run setup:pr
bun run build
node dist/cli.js --help
bun run verify
```

Use the absolute path to the built CLI from the target checkout. The examples below use the installed command name.

## Connect any CLI coding agent

Pulse supports built-in presets (`claude`, `codex`, `pi`, `opencode`, `omp`, `gemini`) and any custom CLI coding agent with zero code changes:

- **MCP server (stdio)**: Run `pulse mcp` or export ready-to-paste client config with `pulse integrate --format mcp`. By default, `pulse mcp` scopes filesystem access to the current working directory (`--root <path>` to add roots, `--allow-any-root` to disable), disables arbitrary `--agent-cmd` (`--allow-agent-cmd` to opt in), and ignores untrusted repo `.pulse.yml` `agents:` definitions (`--trust-repo-agents` to opt in).
- **Self-contained skill**: Export with `pulse integrate --format skill` (no relative package paths).
- **Custom CLI driver via `.pulse.yml`**: Define `agents.<name>` with `binary`, `fix_args`, `read_only_args`, and `prompt_mode` (`arg` or `stdin`). Built-in preset names cannot be overridden by `.pulse.yml`. See [.pulse.example.yml](.pulse.example.yml).
- **Custom CLI driver inline**: Pass `--agent-cmd 'my-agent --fix {prompt}'` (or omit `{prompt}` to deliver prompts via stdin) to `pulse run`, `pulse pr --fix`, or `pulse generate`.

## Check a PR

```sh
pulse pr owner/repository 123
pulse pr owner/repository 123 --wait 900 --gate /trusted/123.json
```

The first command reads GitHub. It reports failed checks, review blockers or missing policy evidence. A green check list alone returns `gate_required`. The second command waits up to 900 seconds. Add `--subscription ID` to wake on an existing GitHub event subscription. Pulse never creates or deletes subscriptions.

Use the [gate input example](vendor/autonomous-pr/assets/gate-input.example.json) as a schema. Add `"repo": "owner/repository"`. Replace every example value with observed evidence. Keep the input outside the PR checkout. Pulse evaluates the gate natively in TypeScript (100% parity with Autonomous PR), verifies the target, draft state and counted GitHub approvals, rejects waived signals and stale or session approvals, and rechecks GitHub before reporting readiness.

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
pulse pr owner/repository 123 --fix custom --agent-cmd "my-agent --fix {prompt}" --check "unit" --job ci.yml:unit --files src/parser.ts
```

Map a failed remote check to one local workflow job. Pulse requires a local failure before calling the fixer. It allows one edit attempt and reruns the same commands. A passing rerun produces `local_candidate` and exit 1. Inspect the diff and run the complete required checks. Publish only with authority. Collect new gate evidence for the resulting SHA. The PR command never commits, pushes, posts, resolves or merges.

## Local CI

```sh
pulse doctor --output json
pulse run --dry-run --jobs lint,test --output json
pulse run --jobs lint,test --max-attempts 1 --output json
pulse run --jobs lint,test --max-attempts 1 --output ndjson
pulse run codex --jobs test --max-attempts 2 --output json
pulse run --watch --jobs test
pulse history --output json
pulse gate /trusted/123.json
pulse integrate --output json
pulse mcp
```

Structured JSON and NDJSON subcommand responses carry `schema_version: 1` on stdout and are validated against strict Zod schemas (raw single-format exports like `pulse integrate --format mcp` or `--format skill` emit the requested config or markdown directly). When `--output json` or `--output ndjson` fails, Pulse writes a redacted `ErrorOutputSchema` JSON object to stderr. One attempt means verification only. More attempts enable editing. Every edit invalidates previous local passes. Watch mode requires `--watch-fix` to edit. The offline gate evaluates supplied input only (`-` reads stdin).

See [migration and coverage](docs/consolidation.md) for defaults, supported jobs, limitations and rollback. All three components use MIT licenses. Retain [Pulse](LICENSE), [Shepherd](vendor/pr-shepherd/LICENSE) and [Autonomous PR](vendor/autonomous-pr/LICENSE) notices.
