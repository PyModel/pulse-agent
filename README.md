# Pulse Agent

Pulse runs local verification jobs, investigates failed GitHub checks and evaluates PR readiness. Any CLI coding agent can drive it through versioned JSON/NDJSON CLI output, the stdio MCP server (`pulse mcp`), or the self-contained [agent skill](skills/pulse/SKILL.md).

## Build from source

**Runtime prerequisites**: **Node 24+** (or Bun for interactive OpenTUI mode), Git and Bash on a POSIX host. Zero runtime Python dependency. GitHub reads require an authenticated `gh` CLI.

**Build and verification prerequisites**: Bun (workspace scripts and `tsup`), `pnpm` (builds `vendor/pr-shepherd`), and Python 3 (runs the upstream `vendor/autonomous-pr/tests/test_gate.py` parity check inside `bun run verify`).

```sh
bun install --frozen-lockfile --ignore-scripts
bun run setup:pr
bun run build:pulse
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
pulse pr owner/repository 123 --expect-head "$HEAD_SHA" --require-check Verify \
  --wait 900 --gate /trusted/123.json
```

The first command reports the PR head, checks, review blockers and missing evidence. Green checks alone return `gate_required`.

For unattended runs, set `HEAD_SHA` to the full lowercase SHA of the revision you reviewed. The second command waits up to 900 seconds for that revision. Replace `Verify` with the exact GitHub check name. Repeat `--require-check` for additional checks. These checks supplement GitHub rules. A missing requested check stays pending. The read-only MCP tool `pulse_pr_status` accepts `expected_head` and `required_checks`.

On github.com, `--subscription ID` can wake the next read from an existing GitHub CLI event subscription. Pulse never creates or deletes subscriptions. Polling still checks for missed events.

Use the [gate input example](vendor/autonomous-pr/assets/gate-input.example.json) as a schema. Add `"repo": "owner/repository"`. Replace every example value with observed evidence. Keep the input outside the PR checkout. Pulse evaluates the gate in TypeScript, verifies the target, draft state and counted GitHub approvals, rejects waived signals and stale or session approvals, and rechecks GitHub before reporting readiness.

| PR exit | Meaning |
| --- | --- |
| 0 | Two green observations with matching head, base, checks, approvals and merge rules around a passing gate |
| 1 | Pending, blocked, stale, failed, missing gate, changed evidence, or local work awaiting remote verification |
| 2 | Invalid input, missing capability, provider failure, expired deadline or repair error |
| 129, 130, 143 | Interrupted by HUP, INT or TERM |

## Reproduce and repair

Inspect the workflow and its scripts first. Only run trusted commands in an isolated, clean checkout at the PR head. Use a matching HTTPS or SSH `origin` on the selected GitHub host. Pulse only edits same-repository PRs with an identified failed `pull_request` job. Local commands run with your account's permissions.

```sh
pulse pr owner/repository 123 --expect-head "$HEAD_SHA" --fix codex --check "unit" --job ci.yml:unit --files src/parser.ts
pulse pr owner/repository 123 --expect-head "$HEAD_SHA" --fix custom --agent-cmd "my-agent --fix {prompt}" --check "unit" --job ci.yml:unit --files src/parser.ts
```

Map the exact check name to the workflow filename and job ID. Pulse automatically requires the selected check on every read. If only another check fails, Pulse reports that failure and leaves the checkout unchanged. A missing selected check prevents readiness.

Repeat `--files PATH` for each allowed tracked file. Pulse reproduces the failure, then rechecks the PR, run, attempt, check ID and local checkout before the edit. Missing job identity, a changed target, a draft, queue membership or an execution error prevents the edit.

Pulse allows one edit per invocation and reruns the same job. A passing rerun produces `local_candidate` and exit 1. Inspect the diff and run the complete required checks. Publish only with authority. Collect new gate evidence for the resulting SHA. The PR command never commits, pushes, posts, resolves or merges.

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
