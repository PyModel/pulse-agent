# Consolidate Pulse

The owner approved local consolidation, implementation and verification. No GitHub destination or PR was supplied. The original Pulse and Shepherd directories lacked Git metadata. The initial local commit preserves the Pulse source. The two source directories used for imports were left in place.

## Acceptance

- [x] Preserve the original Pulse snapshot on local `main` at `60ee2a114eb67db686fd95406220b5d71cc60409`. Develop on `feat/consolidate-pulse`.
- [x] Provide one CLI and one agent workflow for local CI, GitHub reads, bounded waits, policy checks, reproducible local repairs and authorized follow-up.
- [x] Reject false success, stale or ambiguous evidence, unknown lock owners and unexpected edits. Exercise failures, cancellation, recovery and cleanup.
- [x] Run all three local suites, stress checks, build, installed-package checks, independent review and source inventory.
- [x] Document migration, coverage limits and rollback in [the operating guide](../docs/consolidation.md).
- [ ] Live proof requires a trusted target PR, policy and authorized operation. No publication, live model repair, comment resolution or merge was attempted.

## Inventory

The Shepherd 3.4.1 snapshot has 3,309 source files including 241 fixture directories and 82 case rows. Its upstream Git revision is unavailable. The SHA-256 of the sorted file manifest is `406059da7e97ab3607aace831b7f3201402bfe2a27a527a182d8940b5ec48656`. Each manifest line contains the file SHA-256, two spaces, the relative path and a newline. The comparison excludes Finder metadata and Python bytecode.

All files matched except intentional changes to `src/api.status.test.mts`, `src/commands/iterate/helpers.mts`, `src/github/batch-page.mts` and `src/types/iterate.mts`. The added `.npmignore` makes the compiled runtime available in the package. Autonomous PR 1.0.0 comes from Skills revision `d88b3a90661ef33a2d418966f78fdea7a8fffd6c`. All 12 source files are present. Only the gate and its tests changed. The parent MIT license is included.

## Repairs and evidence

| ID | Reproduced problem | Repair and regression evidence |
| --- | --- | --- |
| F1 | Missing selectors, all-skipped jobs, invalid classifications and stale passes could conceal incomplete work. | Filter and runner tests enforce selected jobs, explicit failures and rerunning the suite after edits. |
| F2 | Guards and unsupported script entries could disappear during local execution. | Parser tests reject conditional GitHub commands, manual and partial GitLab scripts, omitted variables and services, guarded Bitbucket stages and mixed pipes. |
| F3 | Timeout, cancellation, callback errors and background children could outlive their run. | Executor and driver tests cover aborts, subprocess errors, output bounds and cleanup. Process stress checks both PIDs after each cancellation. |
| F4 | Watch changes during execution, lock replacement and interrupted state writes could lose work or misreport results. | Lifecycle and history tests cover changed files, lock identity, serialization, unsafe links, corrupt records, recovery and accurate fix labels. |
| F5 | Implicit publication, unscoped staging and changes during hooks could publish an unverified tree. | Git tests use isolated repositories, exact file identities, post-commit tree and parent checks, and an explicit push target. |
| F6 | Stale check rollups and a skipped duplicate of a required check could appear green. | Shepherd pins paginated rollups. Provider tests exercise actual status code with offline responses and reject omitted or conflicting checks. |
| F7 | Aliases could count one approver twice. A failed post-repair read could replay a fix. | Python identity tests and steward tests enforce unique approvals and a single repair attempt. |
| F8 | A checkout with a matching commit from another origin could accept a repair. | The CLI suite checks repository identity, stale heads, dirty trees, local verification and policy target mismatch. |
| F9 | Diagnostic file handling, generated output and package contents needed validation. | Doctor and generation tests check temporary file ownership and malformed output. A package smoke test caught the missing engine. Manifest checks now require it. |

Independent review confirmed fixes for the first seven review findings, then reproduced a missing job selector. A second review confirmed the selector and origin fixes and identified remaining GitLab fields. Three additional regression cases failed before that repair and passed afterward.

## Verification record

The candidate is the source tree committed with this record. The last change after the full run restored local validation guidance in the skill. The final package and its links were retested after that documentation change.

| Gate | Result |
| --- | --- |
| Original local suites | PASS for 249 Pulse and 72 gate tests. First Shepherd run failed five tests. With Git initialized and four workers, 11,361 passed and 26 skipped on case-insensitive storage. No test timeout was raised. |
| `bun install --frozen-lockfile --ignore-scripts` and `bun run verify` | PASS including lint, typecheck, build, package contents, 403 Pulse tests, 73 Python gate tests and 11,387 Shepherd tests. Two upstream Codecov whole-report cases skipped by design. Case-sensitive temporary storage enabled the other 24 tests. |
| `bun run test:stress` and steward tests | PASS for 1,000 cancellations, 2,000 PIDs confirmed gone and 10,000 seeded readiness histories. |
| Shepherd `pnpm run lint`, `pnpm run format:check`, `pnpm run typecheck` | PASS. Knip reported seven configuration hints. |
| `npm pack`, isolated `npm install --ignore-scripts`, installed CLI | PASS. Loaded the status API, evaluated the offline example, ran four CLI integration cases with simulated external tools and checked guide links. |
| `git diff --cached --check` | FAIL for two byte-identical upstream evaluation assets under `vendor/pr-shepherd/evals/tokens/`. Preserved the original report and log for reproducibility. PASS for all other paths. |
| Live GitHub, real model edits, interactive terminal and exhaustive fault testing | NOT_RUN. The local tests do not establish live acceptance or universal reliability. |

Ten warm CLI invocations of the same single echo job yielded median wall times of 56.2 ms before and 49.6 ms after. Median maximum resident sizes were 63,242,240 and 56,107,008 bytes. Median CPU times were 70 and 55 ms. This sample does not predict remote latency, API consumption or repository-scale performance.

Temporary installations and the detached case-sensitive test image were moved to Trash. The next action for live validation is to identify the target repository, PR, trusted policy and applicable authority. Preserve the local branch pending a verified publication destination.

## Default verification speed and integration

The worktree was clean at `4ffc924` before this follow-up. The owner authorized merging the consolidated fixes into local `main`. The source snapshot has no remote. Only the two local task commits are in the merge range.

On an 18-core host, two consecutive runs of `/usr/bin/time -p bun run verify` on the same case-sensitive temporary volume took 76.30 s and 52.06 s. The second run reduced elapsed time by 31.8%. This is a paired observation on this host. Compare the same hardware, storage and checks when retuning.

- Build Shepherd once during setup on every verification run. Build the Pulse bundle after the tests. Standalone `bun run build` still rebuilds both engines.
- Allocate half of available CPU parallelism to Shepherd workers, with a minimum of one and a maximum of eight. Retain subprocess headroom, worker isolation and all original deadlines.
- PASS for both runs. Compared all 994 Vitest file names and per-file counts, the Python suite, process stress totals and package counts. Each run had 11,863 passes and the same two upstream skips. Standalone build and package checks passed again. No cached test result replaces a check.

## Universal agent engine & robustness redesign (`feat/universal-agent-engine`)

Baseline: `main` at `0812d07`.

### Acceptance checklist

- [x] Replace all 7 hardcoded `["claude", "codex"]` checks with one declarative Driver Registry + Generic CLI Driver Protocol (built-in presets for `claude`, `codex`, `pi`, `opencode`, `omp`, `gemini` + arbitrary custom CLI agents via `.pulse.yml` `agents:` or `--agent-cmd`, supporting both `arg` and `stdin` prompt modes).
- [x] Eliminate 100% of inline `node --eval` and `python3 -I -B -c` strings in `src/`.
- [x] Port Autonomous PR `gate.py` to native TypeScript (`src/pr/gate-engine.ts`, `src/pr/gate-repo.ts`) with 100% parity across all `vendor/autonomous-pr/tests/test_gate.py` test vectors plus 150 cross-differential vectors; zero runtime Python 3 dependency.
- [x] Replace inline Shepherd eval with a typed bundled worker (`src/pr/shepherd-worker.ts` -> `dist/shepherd-worker.js`, 975 B) and prove the `<500ms` abort-latency floor with a real subprocess test.
- [x] Remove duplicate YAML parser (`js-yaml`, `@types/js-yaml`) and `zod/v3` shim; use `yaml` and native `zod` v4 consistently.
- [x] Decompose `src/core/ui/run-ui.ts` (948 LOC -> 172 LOC) into `state.ts`, `format.ts`, `view.ts`, and `run-ui.ts`; largest file in `src/` is `src/commands/run.ts` (684 LOC).
- [x] Standardize 100% of CLI subcommands (`doctor`, `run`, `run --dry-run`, `pr`, `gate`, `history`, `generate`, `integrate`) on a versioned (`schema_version: 1`), Zod-validated JSON/NDJSON contract with deterministic exit codes and zero human-text stdout leaks.
- [x] Add `pulse mcp` stdio MCP server (reusing `@modelcontextprotocol/sdk`, exposing 10 tools + `pulse://skill` resource) and `pulse integrate` self-contained skill/config exporter (zero broken `../../vendor/...` relative links).
- [x] Add adversarial safety & invariant verification suite (`tests/core/adversarial-invariants.test.ts`, `tests/drivers/universal-agent.test.ts`, `tests/commands/protocol-mcp-integrate.test.ts`, `tests/pr/gate-parity.test.ts`) covering 10,000 fuzzed gate transitions, 1,000 PR histories, 5 tamper attacks, secret scrubbing, malformed/9 MiB stdout flood, `<500ms` Shepherd worker abort, and zero-code mock CLI agent end-to-end conformance over both generic driver and `pulse mcp`.
- [x] Pass full `bun run verify` and pure-Node CLI/MCP smoke checks.
- [ ] Live GitHub PR execution and real model repair require a trusted target PR and explicit authorization.

### Verification record (`feat/universal-agent-engine`)

| Gate | Result |
| --- | --- |
| `bun run verify` (`setup:pr`, `size.mjs`, `biome check .`, `tsc --noEmit`, Pulse Vitest, process stress, `tsup`, `check-package.mjs`, `test:pr`) | PASS (1m 2s): 29/29 Pulse test files (432/432 tests), 1,000 cancelled trees / 2,000 terminated PIDs, `dist/shepherd-worker.js` 975 B, 1,252 packaged files, 73/73 Python gate tests, 11,363/11,389 Shepherd tests (26 expected case-insensitive skips). |
| Pure Node 24 compiled CLI & MCP stdio smoke (`node dist/cli.js --help`, `gate`, `integrate --format mcp`, JSON-RPC `initialize` + `tools/list` on `node dist/cli.js mcp`) | PASS: all 10 MCP tools (`pulse_doctor`, `pulse_gate_decide`, `pulse_gate_health`, `pulse_gate_policy_chain`, `pulse_gate_setup`, `pulse_history`, `pulse_list_agents`, `pulse_list_jobs`, `pulse_pr_status`, `pulse_run`) listed cleanly. |
| Live GitHub PR / remote mutations / real model edits | NOT_RUN (requires a trusted target PR and explicit authorization). |

## Hostile review hardening & edge-case fixes (`fix/hardening-and-review-fixes`)

Baseline: `main` at `524196a`. Review report: `code-review-524196a.md` (5 CRITICAL, 14 HIGH, 19 MEDIUM, 11 LOW findings).

### Acceptance checklist

- [x] **Pure-Node runtime (`D1`, `D5`, `D6`, `D12`, `D13`)**: Add `src/core/ui/plain-runner.ts` with lazy OpenTUI loading so `node dist/cli.js run` and `run --watch` work on Node 24+ without Bun; split `tsup.config.ts` so only `dist/cli.js` carries `#!/usr/bin/env node`; align `package.json` `engines` + `prepack` and `scripts/check-package.mjs` manifest/shebang/lazy-import assertions; update `bun.lock` workspace name to `pulse-agent`.
- [x] **Security & containment (`A1`–`A18`, `C1`, `C2`, `C5`, `C12`)**: Add `src/core/fs-guard.ts` (`resolveRealPathLexical`, `assertContainedRegularFile`, fd-bounded `readBoundedFile`); prevent `.pulse.yml` from overriding built-in presets and default `trustRepoAgents: false` in read-only/PR/MCP contexts; scope `pulse mcp` to `allowedRoots` (default `[process.cwd()]`) and disable `agent_cmd` unless `--allow-agent-cmd` is passed; block dangerous `extraEnv` overrides (`PATH`, `NODE_OPTIONS`, `DYLD_*`, etc.), isolate internal `git` env/config in `invokeFixer`, protect `.gitignore`, `.git/hooks/*`, `.git/config`, and case-insensitive control paths; expand credential scrubbing (`GITLAB_`, `BITBUCKET_`, `NODE_AUTH_TOKEN`, `DATABASE_URL`, `*_PASSWORD`/`_PRIVATE_KEY`/`_SECRET*`/`_AUTH_TOKEN`); enable YAML `{ merge: true }` and wrap all YAML parse errors into `CIParseError`/`ConfigError` with redaction; fix single-pass `renderArgs`, `tokenizeCommand` empty quoted args, `executor.ts` stdin TDZ/spawn/closePipes lifecycle, and `opencode` preset flags.
- [x] **Gate & Shepherd parity (`B1`–`B11`, `C13`)**: Enforce lexical symlink containment in `policyChain`, null-prototype `chains` map, strict `undefined` vs `null` list validation, `Object.hasOwn` signal lookup, `pr: null` serialization, shared `approvalHolds()` and malformed-review fail-closed checks in `verifyPr`, static `"not JSON"` without raw snippet echo, round-half-to-even `per_1000`, `tableCell` multi-pipe strip, non-blocking async `gate-repo` helpers with `AbortSignal`, `GH_HOST`/`GH_PROMPT_DISABLED` pinning in `provider.ts`, and safe error/float `resetAt` normalization in `shepherd-worker.ts`.
- [x] **CLI/MCP protocol & lifecycle (`C3`, `C4`, `C6`–`C11`, `C14`, `C15`, `D9`–`D11`, `D16`)**: Add bounded async stdin reader for `pulse gate -`, clean MCP shutdown/abort lock release (`shutdownPulseMcpServer`) without persisting aborted runs to history, strict `RunEventSchema` dry-run/no-jobs/abort frames, `ErrorOutputSchema` JSON stderr errors across CLI commands, `resolvePulseCliPath()` via `import.meta.url`, `previewFilter` for `pulse_list_jobs`, `--agent-cmd` precedence, strict `--command`/`--output`/`--limit` validation, full `src/index.ts` exports, and updated docs/skill.
- [x] **Regression & verification (`D2`–`D4`, `D7`, `D8`, `D14`, `D15`)**: Expand `protocol-mcp-integrate.test.ts`, `adversarial-invariants.test.ts`, `gate-parity.test.ts`, and `provider.test.ts`; confirm all 36 previously reproduced findings no longer reproduce; pass full `bun run verify` and pure Node 24 CLI/watch/library/MCP smoke checks.
- [ ] Merge `fix/hardening-and-review-fixes` into `main` (requires owner authorization).

### Verification record (`fix/hardening-and-review-fixes`)

| Gate | Result |
| --- | --- |
| `bun run verify` (`setup:pr`, `size.mjs`, `biome check .`, `tsc --noEmit`, Pulse Vitest, `test:stress`, `tsup`, `check-package.mjs`, `test:pr`) | PASS (49s): 29/29 Pulse test files (436/436 tests), 1,000 cancelled trees / 2,000 terminated PIDs, `dist/cli.js` 241.21 KB, `dist/index.js` 164.19 KB, `dist/shepherd-worker.js` 1.44 KB, `dist/index.d.ts` 23.67 KB, 1,251 packaged files, 73/73 Python gate tests, 11,363/11,389 Shepherd tests (26 expected case-insensitive skips). |
| Re-run 36-finding reproduction harness (`repro-all.ts` + `repro-part2.ts`) | PASS (36/36 `reproduced: false`) |
| Pure Node 24 smoke (`dist/index.js` ESM import, `dist/cli.js run`, `dist/cli.js run --watch` + `SIGINT` lock cleanup, `dist/cli.js integrate`, `dist/cli.js mcp` JSON-RPC + `SIGTERM`, `bun install --frozen-lockfile --ignore-scripts`, `npm pack --dry-run`) | PASS |
| Live GitHub PR / remote mutations / real model edits | NOT_RUN (requires a trusted target PR and explicit authorization) |

## Audit defect hardening (`fix/audit-defects-hardening`)

Baseline: `main` at `ba8c79f314620c07bace2a0a26148d11098bb4a9`. Review batch: `.git/agent-review/B-pulse-audit-1.md` (15 confirmed defects: 7 P1, 8 P2) plus 1 subprocess TTY bug discovered during regression verification.

### Acceptance checklist

- [x] **Security & isolation (`S1`, `S2`, `S5`, `S6`, `S9`)**: Fix `resolveRealPathLexical()` to reject null bytes and split `rawPath` before collapsing `..` (`src/core/fs-guard.ts`); hash Git control files across both `--git-dir` and `--git-common-dir` including `.git`, `config.worktree`, and recursive `hooks/` (`src/drivers/process.ts`); propagate `trustRepoAgents` into `inspectDoctor()`/`inspectAgents()` from MCP `pulse_doctor` (`src/commands/doctor.ts`, `src/commands/mcp.ts`); keep `--dry-run` validating `.pulse.yml` agents with a non-executing stub while passing `{ trustRepoAgents: !opts.dryRun }` to LLM classification (`src/commands/run.ts`, `src/core/filter.ts`); disambiguate colliding workflow job IDs as `<sourceFile>:<job>` and evaluate protected-job regex and `exclude` rules against unqualified job names (`src/core/ci-parser.ts`, `src/core/filter.ts`).
- [x] **MCP & CLI lifecycle (`S3`, `S4`, `S7`, `S11`, `S12`, `S13`, bonus non-TTY Bun guard)**: Track all subprocess-spawning MCP tools (`pulse_doctor`, `pulse_run`, `pulse_pr_status`, `pulse_gate_policy_chain`, `pulse_gate_health`, `pulse_gate_setup`) via `trackMcpTask()` + `closing` guard so `shutdownPulseMcpServer()` aborts and awaits full child teardown (`src/commands/mcp.ts`, `src/commands/doctor.ts`); validate optional nonexistent `pulse_gate_health` outcomes files for root/symlink containment and forward them to `healthAsync()` (`src/commands/mcp.ts`); propagate resolved signal exit codes (`SIGINT`=130, `SIGTERM`=143, `SIGHUP`=129) to NDJSON `run_aborted` frames (`src/commands/run.ts`); mark cancelled siblings aborted when `driver.fix()` returns `{ applied: false }` under `failFast` (`src/core/runner.ts`); track `aborted` count and `overallStatus` in `TuiState`/`buildStatusText()`/`updateRunView()`, render `not_run` rows, drop dead `pipelineStep = 5`, and skip `recordRun()` on aborted interactive runs (`src/core/ui/state.ts`, `src/core/ui/format.ts`, `src/core/ui/view.ts`, `src/commands/run.ts`); emit a single dirty-tree notice in plain-text mode without pre-TUI raw stderr writes (`src/commands/run.ts`, `src/core/ui/plain-runner.ts`); never allow `VITEST=true` to bypass `!process.stdout.isTTY` when loading OpenTUI under Bun (`src/commands/run.ts`).
- [x] **Platform detection, build purity, typecheck & debt (`S8`, `S10`, `S14`, `S15`)**: Prefer `repoRoot` file detection over ambient CI environment variables in `detectPlatform(repoRoot)` with env fallback (`src/core/ci-detect.ts`); remove `rmSync("./dist")` from `tsup.config.ts` into `scripts/clean-dist.mjs` called by `build:pulse` (`tsup.config.ts`, `scripts/clean-dist.mjs`, `package.json`); add `tsconfig.typecheck.json` covering `src/` and `tests/`, wire `bun run typecheck`, and fix all 11 test TypeScript errors and broken assertions (`tests/commands/protocol-mcp-integrate.test.ts`, `tests/core/adversarial-invariants.test.ts`, `tests/core/history.test.ts`); remove dead `src/core/gitignore.ts` and `tests/core/gitignore.test.ts`.
- [x] **Verification**: Add regression tests for all 15 defects (`S1`–`S15`) and verify full `bun run verify`, `GITHUB_ACTIONS=true bun run test`, `bunx knip` dist preservation, and live MCP shutdown child teardown.
- [ ] Merge `fix/audit-defects-hardening` into `main` (requires owner authorization).

### Verification record (`fix/audit-defects-hardening`)

| Gate | Result |
| --- | --- |
| `bun run verify` (`setup:pr`, `size.mjs`, `biome check .`, `tsc --noEmit -p tsconfig.typecheck.json`, Pulse Vitest, `test:stress`, `build:pulse`, `check-package.mjs`, `test:pr`) | PASS (57s): 0 lint/type errors across `src/` and `tests/`, 28/28 Pulse test files (443/443 tests), 1,000 cancelled trees / 2,000 terminated PIDs (`2340ms`), `dist/cli.js` 245.52 KB, `dist/index.js` 167.83 KB, `dist/shepherd-worker.js` 1.44 KB, `dist/index.d.ts` 23.67 KB, 1,251 packaged files, 73/73 Python gate tests, 11,363/11,389 Shepherd tests (26 expected case-insensitive skips). |
| `GITHUB_ACTIONS=true bun run test` | PASS: 28/28 Pulse test files, 443/443 tests. |
| `bunx knip --no-exit-code >/dev/null && test -f dist/cli.js && node dist/cli.js --version` | PASS: `0.1.0` (`dist/` preserved after loading `tsup.config.ts`). |
| Live MCP shutdown teardown & 15-defect reproduction probe (`scratch/repro.ts`) | PASS: all 15 defects resolved; `pulse_doctor` and SIGTERM-ignoring `pulse_gate_policy_chain` children dead upon `shutdownPulseMcpServer()` resolution. |
| Live GitHub PR / remote mutations / real LLM runs / interactive Bun TTY rendering | NOT_RUN (requires a trusted target PR, live credentials, interactive TTY, and explicit authorization). |

## Deep audit hardening & enhancements (`fix/audit-hardening-and-enhancements`)

Baseline: `main` at `0bea0ee`. Review batch: `.git/agent-review/B-pulse-audit-2.md` (96 confirmed findings + 10 confirmed deep-investigation candidates/halves + 18 enhancements `EN1`–`EN18`; approved Option A for `R2`, `R8`, `R77`; `R96` stale/N/A on `main`; `R30` and `R82` skipped after investigation).

### Acceptance checklist

- [x] **Core runtime, FS safety, locks, history, git & executor (`R19`, `R26`–`R29`, `R33`–`R44`, `R52`–`R53`, `R64`–`R70`, `R93`–`R94`, `R99`, `R102`, `R104`, `EN1`, `EN4`, `EN5`, `EN8`–`EN10`, `EN14`–`EN15`)**: Add `assertContainedDirectory`, atomic fd-based `readContainedRepoFile` / `tryReadContainedRepoFile`, linear-time `redact()` + `createRedactor()` + `stripTerminalControl()`, POSIX `which()`, single-shell / `workingDir` / `job.env` / `onLog` / `DRAIN_GRACE_MS` / Darwin post-exit `EPERM` handling in `executor.ts`, `PulseLock` `inStateDir` + `lockName` + legacy root lock check + Linux `bootId` + abort-raced `fileSnapshotAsync` + hybrid `fs.watch`, `.pulse/history.lock` deadlock isolation + atomic history writes, monorepo `git.ts` toplevel + GPG non-interactive guard + `isPushable` ref handling, and `.strict()` protocol schemas.
- [x] **Drivers & sandbox security (`R1`–`R7`, `R71`–`R81`, `R103`, `EN3`, `EN8`, `EN13`)**: Close `R1` (`editEnvironment` credential stripping & dangerous override blocklist with `TRUSTED_ENV_KEYS`), `R2` Option A (pure-FS Git control/protected-path verification before any post-fix `git` invocation, including `.git` symlinks, `config.worktree`, `hooks/`, `modules/`, `refs/replace`, `include.path`, `core.hooksPath`, `core.attributesfile`, and `filter.*` disabling), `R77` Option A (`trustRepoAgents: false` default), `R78` (`--ignore-rules` on Codex), `R79` (`OPENCODE_DISABLE_PROJECT_CONFIG=1` + read-only `OPENCODE_CONFIG_CONTENT`), `R80` (`--model` injection before `--`), `R71`–`R76` Claude stream-json exit/cost/truncation/error handling, `R103` dynamic backtick fences & `truncateErrorLog` clamping, `EN3` (`allowedPaths` enforcement), `EN8` (structured `DriverResult` with `failureCode`/`durationMs`/`costUsd`), and `EN13` (`retryDiff` feedback).
- [x] **CI intelligence, config, runner & UI (`R18`, `R20`–`R25`, `R31`–`R32`, `R35`, `R45`–`R51`, `R54`–`R64`, `R89`, `R102`, `R107`, `EN1`, `EN2`, `EN10`, `EN11`, `EN17`)**: Decompose `ci-parser.ts` into `ci-parser-{yaml,github,gitlab,bitbucket}.ts`, harden YAML depth/alias/size guards & `ci-detect` / `config` / `filter` / `repo-context`, add `Runner` retry/abort/blocked-exit/single-active invariants, and harden `src/core/ui/*` (`plain-runner`, `run-ui`, `view`, `state`, `format`, `renderer`) with ANSI/control stripping, resize/scroll bounds, and safe shutdown.
- [x] **PR steward, Shepherd isolation & gate parity (`R8`–`R9`, `R34`, `R83`–`R92`, `R95`, `R104`–`R107`, `EN8`, `EN12`, `EN15`)**: Implement `R8` Option A (`shepherd-worker.ts` isolated temp cwd/HOME/XDG sandbox + clean env + normalized errors), `R9` / `R88` strict GitHub host/repo validation rejecting `.`/`..` segments and origin parsing (`parseGitHubOrigin`), `R83`–`R87` & `R90`–`R92` & `R95` TypeScript `gate-engine.ts` / `gate-repo.ts` and Python `gate.py` parity fixes (bare `\r`, async git helpers, relative/missing repos, batched merges, >8 MiB output, `verifyPr` fail-closed), `R34` atomic gate file reads with `{ root }`, `EN12` NDJSON progress events, and `EN15` `--repo` / `repoRoot` forwarding.
- [x] **CLI, MCP, packaging & CI (`R10`–`R17`, `R25`, `R38`–`R39`, `R60`, `R97`–`R101`, `R108`, `EN2`, `EN6`–`EN7`, `EN14`, `EN16`, `EN18`)**: Harden `cli.ts` (`exitOverride`, `process.exitCode`, `InputError`->exit 2, strict numeric flags, repeatable `--fix-path`/`--root`, `--model`/`--timeout`), split `run.ts` + `run-helpers.ts`, harden `mcp.ts` (lexical containment before stat, uniform root-denied errors, transport/stdin/EPIPE shutdown, `registerTool` annotations + `structuredContent`, `pulse_dry_run` & `pulse_generate`), add `pulse gate decide|health|policy-chain|setup` + `--verify-pr` (`EN6`), harden `history`/`doctor`/`integrate`/`generate`, expand `src/index.ts` exports (`EN14`), delete legacy `docs/storm-patterns.md` (`R97`), drop unused `execa` (`R99`), move `@opentui/core` to `optionalDependencies`, trim vendored `.d.mts`/docs (`651` packaged files), and add `knip.json` + GitHub-hosted `.github/workflows/ci.yml` (`EN18`).
- [ ] Push `fix/audit-hardening-and-enhancements` and open PR (blocked: no `git remote` is configured and first repository publication requires owner remote URL + confirmation).

### Verification record (`fix/audit-hardening-and-enhancements`)

| Gate | Result |
| --- | --- |
| `bun run verify` (`setup:pr`, `size.mjs`, `biome check .`, `tsc --noEmit -p tsconfig.typecheck.json`, Pulse Vitest, `test:stress`, `build:pulse`, `check-package.mjs`, `test:pr`) | PASS (1m 5s): 0 lint/type errors across `src/` and `tests/` (max `src/` file: `src/core/watcher.ts` 956 lines), 37/37 Pulse test files (661/661 tests), 1,000 cancelled trees / 2,000 terminated PIDs (`2187ms`), `dist/cli.js` 369.35 KB, `dist/index.js` 286.45 KB, `dist/shepherd-worker.js` 6.46 KB, `dist/index.d.ts` 31.72 KB, 651 packaged files, 73/73 Python gate tests, 11,363/11,389 Shepherd tests (26 expected case-insensitive skips). |
| `GITHUB_ACTIONS=true bun run test` | PASS (13.4s): 37/37 Pulse test files, 661/661 tests. |
| `bunx knip --no-exit-code` + `dist/cli.js` preservation | PASS: 0 unused files, 0 unused dependencies, `dist/cli.js` intact. |
| Pure Node 24 compiled CLI, library & MCP stdio smoke (`--version`, `--unknown-flag --output json` exit 2, `gate` example, `integrate --output json`, `dist/index.js` exports, `mcp` JSON-RPC listing all 12 tools) | PASS. |
| Live GitHub PR / remote mutations / real LLM runs / interactive Bun TTY rendering | NOT_RUN (requires a trusted target PR, live credentials, interactive TTY, and explicit authorization). |

## Autonomous PR monitoring and repair reliability

Base `main` at `7457638`. Original checkout `docs/readme-banner-and-assets` at `ca222de` holds separate documentation. The owner's request covers review, current guidance, local hardening and verification. The worktree uses `fix/pr-loop-reliability`. No remote is configured. No publication, live PR mutation or model run.

- [x] F1 Verify Shepherd identity, readiness confirmation and bounded waiting.
- [x] F2 Reproduce stale observations, cancellation and partial reruns. Require fresh failure evidence before an edit. Prevent repeated edits on read retries.
- [x] F3 Separate local execution errors from test failures. Preserve checkout and lock ownership.
- [x] F4 Update hosted CI and preserve the complete suite and required check name.
- [x] F5 Check the packaged instructions against the source skill.
- [x] F6 Confirm cleanup after a hard abort.
- [x] F7 Test the cache file limit separately from its deadline.
- [x] F8 Review the final diff and record verification for this candidate.

### Findings and decisions

| ID | Evidence before repair | Applied behavior |
| --- | --- | --- |
| F1 | `src/pr/provider.ts` and `steward.ts` could accept different successful runs, approvals and requirements at the same SHA. The offline API test caught a replacement status that still returned ready. | Compare the target throughout a wait. Compare identified checks, status contexts, latest approval IDs and normalized merge requirements on both sides of the gate. Block incomplete evidence, drafts, queued PRs and missing required success. Add optional head and check constraints to CLI and MCP. |
| F2 | `vendor/pr-shepherd/src/checks/triage.mts` reported attempt 1 for a failed job on attempt 2. Six CLI fixtures showed an edit after the head, base, check, run, attempt or draft state changed during reproduction. | Match the job and run IDs across REST and GraphQL in read-only status. Refresh after reproduction, recheck the checkout and allow one local edit. Reject fork, push and unidentified job evidence. A local edit never yields remote readiness. |
| F3 | `src/core/executor.ts` returned ordinary failures for setup errors. `src/pr/repair.ts` used a different lock and accepted hidden index paths. | Escalate setup, interruption, output limit and deadline failures. Share the run lock. Recheck the origin, exact job, paths, index flags, clean state and candidate diff. Preserve failed edits for inspection. |
| F4 | The workflow had five mutable action references, no merge-group trigger and a shared main group. Shepherd source checks were manual. | Pin all five actions and tool versions, use distinct main and queue runs, and cancel superseded PR runs only. Keep hosted Ubuntu, read-only permissions and the full Verify chain. Add `bun run check:pr` locally and in CI. |
| F5 | The compiled CLI and MCP used stale instructions in `src/commands/integrate.ts`. The initial package comparison failed. | Embed the checked-in skill during build. Check exported bytes at packaging and through MCP. Keep custom commands separate from resource names. |
| F6 | The forced-abort test in `tests/pr/shepherd-worker.test.ts` found the temporary HOME still on disk. A killed worker cannot run its cleanup. | `src/pr/process.ts` now gives the worker a temporary directory inside the parent cleanup scope. The original cancellation limit still applies. |
| F7 | FAIL `bun run verify` at tree `1e99bd5b1ed8513e60d817df0b33cd767dd48691`. The cache fixture returned 4,804 of 5,000 expected results under load. Two independent caps competed in one test. | Hold the clock fixed for the file limit test. Keep 5,001 real files. Check the 1,500 ms and 1,501 ms boundaries in a separate test. The production limits are unchanged. |

Independent review found six reproducible cases. Tests now cover replacement status IDs, mixed REST and GraphQL job identities, queue entry, minimized approvals, changed policy and resolved threads. The first full run exposed a missing ID in the summary fragment. The repaired selection covers the batch, summary and pagination queries. Two offline fixtures then caught missing feedback on resolved threads. Pulse now reports their thread IDs, comment IDs and outdated flags separately. They no longer force triage on every poll. Default Shepherd behavior stays available.

**Optimization.** A paired Node 24.22.2 test ran `head -c 8388608 /dev/zero` through the local executor four times per revision. Batching log trimming reduced median elapsed time from 555.5 ms at `7457638` to 169 ms with a 1 MiB tail. This synthetic result does not measure hosted CI. The static CI Optimiser audit moved from 0/5 to 5/5 pinned actions. It has no hosted timing data.

- O1 DECLINED_OPTIONAL. Path filtering could leave a required check pending. Keep all PRs and merge groups covered.
- O2 DECLINED_OPTIONAL. The remaining cache suggestions overlap. Measure cold and warm installs on the actual runner before adding Bun or pnpm caches.
- O3 DECLINED_OPTIONAL. Keep test isolation and avoid blanket retries. Require a fresh observation after events. Respect server delay hints and stop after five consecutive quota retries.

### Primary sources checked in December 2026

- GitHub's [December 2 event policy](https://github.blog/changelog/2026-12-02-github-actions-will-block-pull-request-target-by-default-in-affected-public-repo) affects public repositories. Keep ordinary `pull_request` verification. Follow [secure use](https://docs.github.com/en/actions/reference/security/secure-use) and [merge queue guidance](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue).
- The [December 17 PR Overview preview](https://github.blog/changelog/2026-12-17-pull-request-overview-page-improvements-public-preview) supports individual reruns and review dismissal. Revalidate both. GitHub's [required check behavior](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks) permits some skipped and neutral outcomes. Pulse requires actual success for required checks.
- GitHub's [December 19 App federation preview](https://github.blog/changelog/2026-12-19-github-apps-now-trust-actions-workflows-as-credentials) lets trusted workflows use OpenID Connect. This workflow needs no App credential or OpenID Connect token. Keep only read access to repository contents.
- Apply [GitHub quota guidance](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api). Treat [GitHub CLI event streams](https://github.blog/changelog/2026-11-18-wait-for-pull-request-events-with-github-cli) as an optional preview. [Listener events](https://cli.github.com/manual/gh_event_listen) cannot replay missed activity.

### Candidate verification

The code and documentation tree before this task record is `1997dce58c7ddbff12f01af6ddcd061b4649e5e0`. GitHub and editor tests use SIMULATED_PROVIDER. Local versions were Node 24.22.2, Bun 1.5.0, pnpm 12.26.0 and Python 3.15.3. The pinned hosted versions differ.

- PASS `bun install --frozen-lockfile --ignore-scripts` and `actionlint .github/workflows/ci.yml` (1.7.12).
- PASS compiled Node CLI, offline gate and library, stdio MCP discovery of 12 tools, custom CLI command and identical skill exports. An isolated Git fixture confirmed ready, pending, changed attempt with zero edits, and a local candidate with one edit and unchanged HEAD.
- PASS `node node_modules/vitest/vitest.mjs run tests/pr/{provider,steward}.test.ts` (121 tests). PASS the same command in Shepherd for `src/commands/iterate/gh-cache.test.mts` (12 tests).
- PASS `bun run verify` on case-sensitive APFS in 212.75 seconds. All 757 Pulse tests and 73 Python gate tests passed. Shepherd passed 11,388 tests in 969 files. Two Codecov whole-report cases have existing exclusions at `vendor/pr-shepherd/src/classify/standard/standard.test.mts:89`. The stress test cancelled 1,000 process trees and terminated 2,000 PIDs. Packaging verified 652 files. No worker home remained after the final run.
- PASS `GITHUB_ACTIONS=true bun run test` locally (757 tests, 38 files). PASS `git diff --cached --check` and SHA-256 comparison of all 58 tested files after verification.
- The final review checked state changes, evidence handling, entry points, tests, CI permissions and the packaged instructions. The temporary test disk was ejected and moved to Trash.
- Advisory output remains unchanged in scope. Biome reports 12 complexity warnings across the gate code and test suites. Shepherd reports seven Knip configuration hints. Its formatter uses the defaults.
- BLOCKED hosted CI, repository rule inspection and PR delivery. No Git remote is configured. The owner must identify the target. First publication of the eleven existing commits needs explicit approval. Prefer a private repository.
- NOT_RUN live GitHub PR and live model. No PR target was supplied. No publication, deployment or merge occurred.

### Default PR suite speedup

Both worktrees were clean at the start. At `bace096` the gate took 7.41 seconds before Shepherd ran for 142.37 seconds. Run these independent suites together on four or more available CPUs. Keep the eight-worker ceiling, per-file isolation and all timeouts. Use separate temporary directories and wait for both suites before cleanup.

- PASS `bun run test:pr` with runner blob `5c0b8af` on case-sensitive APFS in 89.78 seconds. The 6.35-second Python suite overlapped Shepherd. Host load varied, so the total difference cannot establish a repeatable speedup. All 969 file names and counts matched. Python passed 73 tests. Shepherd passed 11,388 with the same two exclusions.
- PASS three paired simulated runs of 200 ms and 300 ms tasks. Median wall time fell from 604 to 369 ms. Failure probes covered each suite, simultaneous failures, missing Python, serial success and serial failure. All temporary directories were cleaned.
- PASS `bun run lint` and `git diff --cached --check`. Only the runner and this record changed. The upstream suites ran again. Other checks above cover unchanged inputs.

## Shared PR monitoring and repair flow

Continue the local candidate at `654caa1` in `fix/pr-loop-reliability`. Both checkouts were clean. The owner requested a replacement implementation and verification. Keep CLI JSON, NDJSON, MCP, one local edit, read-only remote behavior and the existing authorization boundary. No new dependencies or remote changes.

- [x] F1 Route CLI and MCP through one monitored request. Include the repair check on every read and preserve path restrictions.
- [x] F2 Validate status-specific output and require matching target, policy, complete check and review evidence for readiness.
- [x] F3 Make decisions explicit. Preserve the pinned target through retries, check deadlines before I/O and keep edits outside retries.
- [x] F4 Verify the parallel suite runner handles cancellation, spawn failure, simultaneous failure and cleanup.
- [x] F5 Review and run the affected tests, full suite and compiled CLI and MCP checks. Record results and delivery limits.

### Findings and verification

- F1 A green lint job could produce `ready` when the selected unit job was missing. An unrelated failure could reach the repair adapter. The common monitor pins the host and checks on each read. Only the selected failure can start repair. MCP stays read-only and enforces allowed roots.
- F2 The version 1 parser accepted incomplete and contradictory results. It now checks each status against the evidence. Existing wire names and exit codes remain. Consumers that introspect the Zod schema must use the union's `.options` instead of object `.shape`.
- F3 A later observation could lose the original target. The read loop now retains it, bounds I/O admission and enforces minimum delays after early wakeups. Local work starts once, outside provider retries. A failed refresh preserves the file list and marks verification unavailable.
- F4 Interrupting the parallel runner could leave workers alive. It now terminates both process groups, waits for closure and checks the original temporary directory before cleanup. Twelve runner tests cover serial and parallel execution, signal exits, failed spawns and cleanup.
- F5 Independent review prompted more tests for contradictory results and MCP confirmation. Regression probes failed before each repair. The compiled test with a missing selected job returned pending without starting the editor.

Local results apply to tree `d2d9fe3d746e505563e7c5eace86123d165948d0` before this record. The staged tree and input hashes matched after verification.

- PASS `actionlint .github/workflows/ci.yml`, `bun install --frozen-lockfile --ignore-scripts` and `git diff --cached --check`.
- PASS `bun run verify` on case-sensitive APFS in 153.35 seconds. All 805 Pulse, 11,388 Shepherd and 73 gate tests passed. Shepherd kept two existing Codecov exclusions. The stress test cancelled 1,000 process trees with 2,000 PIDs. Package validation covered 652 files. Biome reported 12 complexity warnings. Knip reported seven configuration hints.
- PASS `GITHUB_ACTIONS=true bun run test` locally with all 805 tests. PASS compiled Node library, gate, CLI JSON and NDJSON, skill exports and stdio MCP with 12 tools. A disposable Git fixture used SIMULATED_PROVIDER for GitHub and the editor. A changed attempt stopped the edit. A stable failure produced one verified local change with no commit or remaining lock.
- BLOCKED_INCOMPLETE / WAITING_AUTHORIZATION for publication and hosted CI. No remote is configured. The owner must identify the destination and authorize first publication of the existing history if needed. Live GitHub and real model runs remain NOT_RUN. No push, merge or deployment occurred.

### Repeated local type checks

Both worktrees were clean at `405ffec`. Enable TypeScript's incremental dependency tracking only in `tsconfig.typecheck.json`. The ignored build information stays in `node_modules/.cache`, outside the bundle. A fresh install without this file starts cold. No CI cache is shared.

- PASS `bun run typecheck` and `bun run lint`. Before and after, `tsc --listFilesOnly` reported the same 612 files in the same order. A temporary producer changed its exported type. The unchanged consumer failed with TS2322 twice. Correction and removal each passed.
- Three interleaved pairs with TypeScript 5.9.3 measured median wall time of 8.16 seconds with `--incremental false` and 3.36 seconds warm. Median user CPU fell from 4.07 to 1.36 seconds. The first cold check took 8.33 seconds. Host load varied. These measure repeated type checks only.
- The full run above covers unchanged runtime, workflow, tests and builds. Only the typecheck configuration and this record changed in the retro.

## Public repository and README

The owner selected `PyModel/pulse-agent` and requested publication of `main`, a repository description and a single SVG title. Local `main` advanced from `7457638` to `a0c2211` with the original four commits. The earlier remote blocker is resolved. The destination is an empty public repository. Keep the separate design branch intact.

- [x] Verify the destination, identity, publication history and workflow. Review all 12 scanner matches in the original commits. They are synthetic test fixtures for redaction.
- [x] Set the GitHub description and read it back.
- [x] Render the single SVG title in Chromium at 320 and 960 pixels in both color themes. Check the fallback text and all eight local README references.
- [x] Check the distribution. The added package assertion first failed because the README banner was absent. The package now includes the SVG among 653 files. The package description matches GitHub.

Publication requires a passing `bun run verify` on the final tree. Use the GitHub Actions result on the published SHA for hosted verification.

### Hosted MCP conformance

GitHub accepted the public push of `a0d6d17`. The local suite passed. [Hosted CI](https://github.com/PyModel/pulse-agent/actions/runs/51960784880) failed on the doctor success assertion in `tests/commands/protocol-mcp-integrate.test.ts`. Reproduced at line 453 with no agent on PATH. The only failed diagnostic was Agent CLI. The test depended on a developer's installed tools.

- Keep the production doctor and its failure semantics. Exercise the real MCP client with Git alone, then with an executable agent fixture. Restore PATH before the other tools run.
- Verify both host configurations, the packaged CLI and the full suite. Check the published revision on GitHub.

## Native Pulse Agent monorepo

Start from published `ac8f6ef` in the isolated `pr-loop` worktree. The owner requests full adoption of both engines and removal of the vendor trees. Preserve the original design checkout and existing MIT notices.

- [x] F1 Use one root dependency install and lock, one build, one verification workflow and one distributable Pulse Agent package. Remove standalone publishing, hooks and nested CI.
- [x] F2 Incorporate the PR engine as a private workspace. Support the full CLI, programmatic API, MCP, plugins, schemas and GraphQL assets. Preserve isolated observation and all review and repair safeguards.
- [x] F3 Incorporate gate evidence, policy guidance and parity tests. Keep one production TypeScript gate and a test-only Python reference.
- [x] F4 Check the clean package and installed CLI outside the repository. Reject missing resources or dependency on either old tree.
- [x] F5 Review, run all checks including both original suites, confirm removal and publish the verified task branch for hosted checks.

### Decisions and evidence

- Use one public executable, `pulse`, with advanced operations under `pulse engine`. Keep configuration, comment markers, watch state and plugin IDs stable. Only the explicit advanced server exposes engine write tools.
- Keep repository-specific Sonar rules as examples. Remove separate installers, release workflows, site publishing and automatic plugin permission grants.
- Preserve both MIT notices in `licenses/`. The TypeScript gate accepts newline or NUL path lists. Use the Python reference only to verify parity.
- An isolated home prevented the native macOS keychain lookup. Preserve the original home for the GitHub CLI authentication child alone. A live read of merged PR 1 returned its correct head and `blocked` with reason `PR MERGED`.
- Installing the tarball outside the checkout verified all four engine imports, strict consumer types, the offline gate, playbooks and separate stdio MCP tool lists.
- The shorter adapter removed seven measured benchmark losses. Remove exactly those stale allowances. The original 92 accepted cases now total 85, with zero new allowances. Run the offline cost check in the default suite.
- Verify the staged tree on a case-sensitive filesystem and record the final results on the pull request. No registry publication or live PR mutation belongs to the checks.

### Review follow-up on PR 2

The initial integration passed 12,645 local tests. Two whole-report classifier cases have explicit exclusions. The clean checkout must have a commit for Git HEAD checks. Publication used the task branch grant.

An independent review found two cases at `c192697`. An empty trusted ref fell back to working-tree policy. A NUL-delimited path with a literal leading quote was misidentified as Git-quoted output. Both failed the new tests before correction. Validate explicit refs across policy, health and setup. Treat NUL-delimited paths as literal. Preserve the existing rejection of Git-quoted text input. The example now stops if a revision lookup fails. The PR verification report tracks the final tree and hosted status.

### Local speedup for Git tests

Both worktrees were clean before the retro on `33751b5`. Keep this follow-up local. The published PR has its own verification results.

- [x] Build the two initial Git histories once per test run. Preserve the trailing newline in the hardening fixture. Copy the entire repository for each test and create each bare remote separately. No persistent cache or shared writable Git state is needed.
- [x] PASS `bun run test tests/core/git.test.ts` with the same 25 test bodies. One timed pair took 10.03 seconds before and 6.21 seconds after. PASS shuffled execution with seed 33751. No fixture directories remained in the isolated temporary directory.
- [x] PASS `bun run test` with 821 tests in 39 files. PASS `bun run typecheck`, `bun run lint` with 12 existing warnings, and `git diff --check`. Run the full verification workflow again before publishing this separate test change.

## Streamline hardening and PR delivery (`feat/streamline-pulse-agent`)

Target: `PyModel/pulse-agent` (public, base `main` at `d7f9acb`, account `elkaix`, no `POLICY.md` or branch protection on `origin/main`).
Authorized actions: repair `B-pulse-streamline-1` items `S1`-`S9` (Option A, skip live model probe `S10`), reconcile independent review findings, verify locally, commit and push `feat/streamline-pulse-agent`, open a PR against `main`, and monitor hosted `Verify` CI read-only via `pulse pr` (no merge).

- [x] `S1` + independent review #1/#2/#4/#6 (`src/drivers/worktree.ts`): separate staged/unstaged patch baselines, pin and verify `HEAD`, disable `filter.*` git drivers, pre-validate untracked copies (no symlinks, ancestor symlink walk in both `wtDir` and `cwd`, exact canonical destination, protected-path and collision refusal), check all git exit codes, handle revert-to-HEAD, and use uncancelled rollback on apply/copy failure or abort.
- [x] `S2` + independent review #8 (`src/pr/process.ts`): per-instance worker ownership in `createShepherdSession` so delayed `close` cannot kill a replacement worker, `stdin` error/writable guards against uncaught `EPIPE`, pre-parse 16 MiB line cap, `signalCode === null` reuse guard, and direct `proc.kill("SIGKILL")` fallback.
- [x] `S3` + independent review #7 (`src/drivers/acp.ts`): `stdin` error/writable guards against uncaught `EPIPE`, non-empty `sessionId` and `stopReason` validation, pre-parse 8 MiB line cap, `-32601` replies for unknown server JSON-RPC requests, bounded child-exit await in `finally`, repo-relative binary resolution, explicit `--model` refusal, and finite timeout clamping.
- [x] `S4` + independent review #9 (`src/commands/mcp.ts`): hard `MAX_TASKS` (64) cap on concurrent active async tasks, non-read-only `pulse_task` annotations, teardown-awaiting cancel, and separate lock-error vs caller-cancel status classification.
- [x] `S5` + `S9` + independent review #3/#12 (`.github/workflows/ci.yml`, `package.json`, `package-lock.json`, `README.md`, `CONTRIBUTING.md`, `docs/consolidation.md`, `.pulse.example.yml`, `src/commands/integrate.ts`): exact dependency pins, committed `package-lock.json`, `npm ci --ignore-scripts --no-audit --no-fund` in CI, workspace-scoped `npm run knip`, and updated Node 24 / npm documentation.
- [x] `S6` + independent review #10 (`src/core/executor.ts`, `src/core/ci-parser-github.ts`): cap `job.timeoutSeconds` to `LocalExecutor.timeoutSeconds`, clamp sub-second `timeout-minutes` to `>= 1s`, and log step timeout duration on step expiry.
- [x] `S7` (`src/cli.ts`): fail closed (exit 2) when `pulse mcp --engine` is combined with `--root`, `--allow-any-root`, `--allow-agent-cmd`, or `--trust-repo-agents`.
- [x] `S8` (`src/pr/repair.ts`, `src/drivers/{types,process,acp}.ts`): propagate `alreadyIsolated: true` so `pulse pr --fix acp` uses one isolated worktree without nesting.
- [x] Independent review #5/#11 (`src/core/config.ts`, `src/drivers/registry.ts`, `src/drivers/process.ts`, `src/core/filter.ts`): share `CustomAgentConfigSchema` (allowing `protocol: acp` in `.pulse.yml`), refuse read-only CLI invocation for ACP specs without explicit `read_only_args`, and pass `repoRoot` to `which()`.
- [ ] `S10` skipped per owner selection (live `agy acp` model call not authorized).

### Local verification record

- PASS `npm ci --ignore-scripts --no-audit --no-fund` (208 packages, 1s).
- PASS `npm run verify` (1m11s, Node v24.24.0 / npm 11.21.3): 0 oxlint warnings/errors, 100 files formatted, `tsc` typecheck clean, 40/40 Pulse test files (817/817 tests), 1,000 cancelled trees / 2,000 terminated PIDs (2,362 ms), 1,365 packaged files verified, PR evals bench gate 85/85 accepted (0 pending), `check:pr` clean, `test:pr` 966 passed / 3 skipped (11,400 passed / 26 skipped on case-insensitive APFS).
- PASS `npm run knip` (0 issues across `.` and `packages/pr-engine`), `GITHUB_ACTIONS=true npm run test` (40/40, 817/817), `node dist/cli.js doctor --output json` (`ok: true`), `node dist/cli.js run --dry-run --output json` (1 runnable job `verify`), and `git diff --check`.
- Coverage gaps: no case-sensitive local volume (26 APFS skips, covered by hosted Ubuntu CI), no local `actionlint`, no live model calls or PR mutations.

## Autonomous PR loop

Use 43579f0 as the verification baseline. See [the design and source review](../docs/research/pulse-verification-plan.md) and [the operator guide](../docs/follow.md). Keep write permissions explicit and local to one PR.

- [x] Bind a single loop to one trusted PR, head, base, independent evidence producer and explicit grants.
- [x] Reproduce scoped failures and verify each candidate before normal push. Retire stale evidence after a push.
- [x] Bind Steward retries to current conversation and revision. Block empty verification.
- [x] Use the live Pulse gate between matching observations. Submit only on strict protections or verified queue rules.
- [x] Persist intent before writing. Confirm remote outcomes without replay. Test cancellation and recovery.
- [x] Check current GitHub guidance, exercise local suites and validate read-only behavior on a closed GitHub PR.

The verification report on the implementation PR tracks the final candidate and hosted checks. A controlled live write pilot requires a trusted policy producer, enforced strict protection or queue rules, and an authorized target. No merge, release or rule change is part of this implementation.
