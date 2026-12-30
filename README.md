![Pulse Agent](assets/banner.svg)

[![npm version](https://img.shields.io/npm/v/%40pymodel%2Fpulse-agent?logo=npm&logoColor=white&color=CB3837)](https://www.npmjs.com/package/@pymodel/pulse-agent)
[![npm downloads](https://img.shields.io/npm/dt/%40pymodel%2Fpulse-agent?label=downloads&color=CB3837)](https://www.npmjs.com/package/@pymodel/pulse-agent)

**Pulse Agent** runs CI locally, monitors GitHub pull requests, and verifies repairs. In repair mode, it reproduces a failed check, asks a coding agent for a scoped fix, and reruns the same job.

The `pulse pr` command leaves fixes in your checkout for review. It never commits, pushes, comments, resolves threads, or merges. Use [`pulse follow`](docs/follow.md) for one PR with separate repair and merge permissions. [`pulse steward`](#look-after-open-pull-requests) handles routine upkeep without approving or merging.

## Get started

Use Node.js 24+, Git, and Bash on a POSIX host. Sign in with the GitHub CLI (`gh`) to read pull requests.

```sh
npm install --global @pymodel/pulse-agent
pulse --help
```

Each [GitHub release](https://github.com/PyModel/pulse-agent/releases) also carries the same package with its SHA-256 checksum. To build from source instead:

```sh
git clone https://github.com/PyModel/pulse-agent.git
cd pulse-agent
npm ci --ignore-scripts
npm run build
node dist/cli.js --help
```

Try the bundled approval policy example offline. This command evaluates the supplied evidence without contacting GitHub.

```sh
node dist/cli.js gate examples/gate-input.example.json
```

The examples below use the installed `pulse` command. For a source build, substitute `node /absolute/path/to/pulse-agent/dist/cli.js`.

## Updates

From version 0.2.0, a global npm install updates itself. Pulse Agent checks npm once a day in the background and installs releases that are at least three days old. The new version starts with your next command, and running processes keep the version they started with.

```sh
pulse update             # install the newest release now
pulse update --auto off  # turn automatic updates off, or on again
pulse doctor             # show the version and the last update result
```

- An update installs only if npm verifies every package signature and the signature of this repository's release workflow. This needs npm 11.12 or later.
- Automatic updates never run in CI or npm scripts. Set `PULSE_AUTO_UPDATE=0` to turn them off for one environment.
- Project dependencies, `npx` and other package managers keep the version they chose.
- Updates live in `~/.local/share/pulse-agent`, or under `XDG_DATA_HOME`. To return to a specific version, turn automatic updates off and install it with `npm install --global`. When you uninstall Pulse Agent, delete that directory too.

## Monitor a pull request

```sh
pulse pr owner/repository 123
```

The first read reports the head SHA, checks, review blockers, and missing evidence. Green checks alone return `gate_required`.

The isolated monitor ignores CodeRabbit’s bot-authored walkthrough on the PR conversation. Human copies, unresolved threads, and separate review summaries still require review. `pulse pr` has no local acknowledgment across runs. After you review a summary, an authorized reviewer can minimize it on GitHub. This hides the whole summary, including later edits while minimized. Leave it visible to keep checking for edits.

For unattended monitoring, set `HEAD_SHA` to the full lowercase SHA you reviewed. Replace `Verify` with an exact check name.

```sh
pulse pr owner/repository 123 --expect-head "$HEAD_SHA" \
  --require-check Verify --wait 900 --gate /trusted/123.json
```

- Repeat `--require-check` to supplement GitHub rules. A missing check stays pending. Required checks must succeed.
- Prepare a trusted [gate input](examples/gate-input.example.json) outside the PR checkout. Set `"repo": "owner/repository"` and replace all sample values with observed evidence.
- Pulse Agent verifies the target, draft state, and counted GitHub approvals. It rejects waived signals, stale approvals, and session approvals. It reads GitHub again before reporting readiness.
- On github.com, `--subscription ID` uses an existing GitHub CLI event subscription to wake the monitor. Polling still covers missed events. The monitor never creates or deletes subscriptions.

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
2. Pulse Agent requires the selected check on every read. Only its failure can start a repair, and only for a same-repository `pull_request` job.
3. After reproducing the failure, it rechecks the PR, run, attempt, check ID, and local checkout. Missing identity, a changed target, a draft, queue membership, or an execution error stops the edit.
4. Each invocation permits one edit and reruns the job. A passing rerun returns `local_candidate` with exit code `1`. Inspect the diff and run the full checks before publishing. Collect fresh gate evidence for the new SHA.

## Follow one pull request through CI and merge

```sh
pulse follow owner/repository 123 --plan "$HOME/.config/pulse/123.json" --expect-head "$HEAD_SHA"
```

Start without write permissions. Read [the setup and evidence contract](docs/follow.md) before enabling automation.
Add `--push codex` to reproduce a mapped CI failure, verify a repair and push a normal commit.
Pulse waits for the new checks and runs the live policy gate again. Add `--merge squash` or `--merge queue` only with authority for that PR and its downstream effects. Pulse confirms the merge on the target branch.

## Look after open pull requests

```sh
pulse steward owner/repository --dry-run  # show the work and change nothing
pulse steward owner/repository --watch    # keep working until interrupted
```

`pulse steward` fixes failing checks, merge conflicts, and review comments with your coding agent, and pushes the fixes to the pull request. It works on a pull request after someone with write access comments `/steward`, and stops after `/steward stop`. Configure verification commands on the default branch before use. Thread replies and resolution require an explicit opt-in.

Read [the Steward guide](docs/steward.md) before you turn it on. It covers settings, GitHub Actions, and security.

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

Pulse Agent includes presets for `claude`, `codex`, `pi`, `opencode`, `omp`, `gemini`, `agy`, and `acp`.

| Interface | How to use it |
| --- | --- |
| MCP over stdio | Start `pulse mcp` or export client configuration with `pulse integrate --format mcp`. The read-only `pulse_pr_status` tool accepts `expected_head` and `required_checks`. |
| [Agent skill](skills/pulse/SKILL.md) | Export standalone instructions with `pulse integrate --format skill`. |
| Custom CLI | Add a named agent in [`.pulse.yml`](.pulse.example.yml) or pass `--agent-cmd 'my-agent --fix {prompt}'` to `pulse run`, `pulse pr --fix custom`, or `pulse generate`. |

MCP restricts filesystem access to the current directory by default. Add trusted roots with `--root`. The flags `--allow-any-root`, `--allow-agent-cmd`, and `--trust-repo-agents` expand access. Enable them only for trusted clients and checkouts.

Custom agents use `binary`, `fix_args`, `read_only_args`, and `prompt_mode` (`arg` or `stdin`). Built-in preset names are reserved.

Structured JSON and NDJSON responses include `schema_version: 1` on stdout. The CLI validates them with Zod and writes redacted JSON errors to stderr. Single-format exports emit the requested content directly.

## Advanced PR operations

Use `pulse engine --help` for stacks, review replies, merge queues, and the PR journal. List the built-in procedures offline with `pulse engine playbook`.

**Use the engine only in a trusted checkout with permission to write.** It can run repository classifiers and change GitHub state. For read-only monitoring, use `pulse pr` or `pulse mcp`.

See the [PR engine reference](packages/pr-engine/docs/README.md) and [approval policy](docs/policy/README.md).

## Verify Pulse Agent

Run `npm run verify` for the full suite. Gate parity is verified natively in TypeScript against frozen cross-differential vectors. The CLI evaluates gates in TypeScript and accepts `-` for standard input.

## License

Pulse Agent is licensed under the [MIT License](LICENSE).
