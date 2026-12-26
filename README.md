![Pulse Agent](assets/banner.svg)

Pulse monitors GitHub pull requests and reproduces failed checks locally. It can ask a coding agent to make one scoped edit, rerun the same job, and report what changed.

**A local fix is separate from PR readiness.** The PR command leaves edits in your checkout. It never commits, pushes, comments, resolves threads, or merges.

## Get started

Use Node.js 24+, Git, and Bash on a POSIX host. Building from source requires Bun and pnpm. Sign in with the GitHub CLI (`gh`) to read pull requests.

```sh
git clone https://github.com/PyModel/pulse-agent.git
cd pulse-agent
bun install --frozen-lockfile --ignore-scripts
bun run setup:pr
bun run build:pulse
node dist/cli.js --help
```

Try the bundled approval policy example offline. This command evaluates the supplied evidence without contacting GitHub.

```sh
node dist/cli.js gate vendor/autonomous-pr/assets/gate-input.example.json
```

The examples below use `pulse` for the built CLI. From another checkout, substitute `node /absolute/path/to/pulse-agent/dist/cli.js`.

## Monitor a pull request

```sh
pulse pr owner/repository 123
```

The first read reports the head SHA, checks, review blockers, and missing evidence. Green checks alone return `gate_required`.

For unattended monitoring, set `HEAD_SHA` to the full lowercase SHA you reviewed. Replace `Verify` with an exact check name.

```sh
pulse pr owner/repository 123 --expect-head "$HEAD_SHA" \
  --require-check Verify --wait 900 --gate /trusted/123.json
```

- Repeat `--require-check` to supplement GitHub rules. A missing check stays pending. Required checks must succeed.
- Prepare a trusted [gate input](vendor/autonomous-pr/assets/gate-input.example.json) outside the PR checkout. Set `"repo": "owner/repository"` and replace all sample values with observed evidence.
- Pulse verifies the target, draft state, and counted GitHub approvals. It rejects waived signals, stale approvals, and session approvals. It reads GitHub again before reporting readiness.
- On github.com, `--subscription ID` uses an existing GitHub CLI event subscription to wake the monitor. Polling still covers missed events. Pulse never creates or deletes subscriptions.

| PR exit code | Meaning |
| --- | --- |
| `0` | Two green reads agree on the head, base, checks, approvals, and merge rules around a passing gate |
| `1` | Pending, blocked, stale, failed, changed, missing a gate, or awaiting remote verification |
| `2` | Invalid input, missing capability, provider failure, expired deadline, or repair error |
| `129`, `130`, `143` | Interrupted by HUP, INT, or TERM |

## Repair a failed check

Review the workflow and its scripts first. Local commands run with your account's permissions. Use a clean, isolated checkout of the PR head with a matching HTTPS or SSH `origin`.

```sh
pulse pr owner/repository 123 --expect-head "$HEAD_SHA" \
  --fix codex --check unit --job ci.yml:unit --files src/parser.ts
```

1. Map the exact check name to its workflow filename and job ID. Repeat `--files` for each allowed tracked file.
2. Pulse requires the selected check on every read. Only its failure can start a repair, and only for a same-repository `pull_request` job.
3. After reproducing the failure, Pulse rechecks the PR, run, attempt, check ID, and local checkout. Missing identity, a changed target, a draft, queue membership, or an execution error stops the edit.
4. Pulse permits one edit per invocation and reruns the job. A passing rerun returns `local_candidate` with exit code `1`. Inspect the diff and run the full checks before publishing. Collect fresh gate evidence for the new SHA.

## Run local CI

```sh
pulse doctor --output json
pulse run --dry-run --jobs lint,test --output json
pulse run --jobs lint,test --max-attempts 1 --output ndjson
pulse run codex --jobs test --max-attempts 2 --output json
pulse run --watch --jobs test
pulse history --output json
```

One attempt only verifies. Additional attempts permit repairs. Each edit invalidates earlier local passes. Watch mode requires `--watch-fix` to edit.

## Connect a coding agent

Pulse includes presets for `claude`, `codex`, `pi`, `opencode`, `omp`, and `gemini`.

| Interface | How to use it |
| --- | --- |
| MCP over stdio | Start `pulse mcp` or export client configuration with `pulse integrate --format mcp`. The read-only `pulse_pr_status` tool accepts `expected_head` and `required_checks`. |
| [Agent skill](skills/pulse/SKILL.md) | Export standalone instructions with `pulse integrate --format skill`. |
| Custom CLI | Add a named agent in [`.pulse.yml`](.pulse.example.yml) or pass `--agent-cmd 'my-agent --fix {prompt}'` to `pulse run`, `pulse pr --fix custom`, or `pulse generate`. |

MCP restricts filesystem access to the current directory by default. Add trusted roots with `--root`. The flags `--allow-any-root`, `--allow-agent-cmd`, and `--trust-repo-agents` expand access. Enable them only for trusted clients and checkouts.

Custom agents use `binary`, `fix_args`, `read_only_args`, and `prompt_mode` (`arg` or `stdin`). Built-in preset names are reserved.

Structured JSON and NDJSON responses include `schema_version: 1` on stdout. Pulse validates them with Zod and writes redacted JSON errors to stderr. Single-format exports emit the requested content directly.

## Verify the project

Run `bun run verify` for the full suite. Python 3 runs the upstream gate parity tests. The CLI evaluates gates in TypeScript and accepts `-` for standard input.

See [migration and coverage](docs/consolidation.md) for supported jobs, limitations, and rollback. Retain the MIT notices for [Pulse](LICENSE), [Shepherd](vendor/pr-shepherd/LICENSE), and [Autonomous PR](vendor/autonomous-pr/LICENSE).
