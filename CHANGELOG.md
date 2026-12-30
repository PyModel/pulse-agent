# Changelog

## [0.6.0](https://github.com/PyModel/pulse-agent/compare/v0.5.0...v0.6.0) (2026-12-30)


### Fixed

* **pr:** recognize CodeRabbit walkthroughs in isolated monitoring ([#19](https://github.com/PyModel/pulse-agent/issues/19)) ([@elkaix](https://github.com/elkaix)) ([b650056](https://github.com/PyModel/pulse-agent/commit/b65005697ed91d50c29cc21ba15e35d45b5bc8a2))

## [0.5.0](https://github.com/PyModel/pulse-agent/compare/v0.4.0...v0.5.0) (2026-12-29)


### Fixed

* **pr:** separate minimized comments in stateless status reads ([#14](https://github.com/PyModel/pulse-agent/issues/14)) ([@elkaix](https://github.com/elkaix)) ([8732b72](https://github.com/PyModel/pulse-agent/commit/8732b72847393fb569e8e358d98b47972d0e380a))


### Documentation

* **skill:** require proper fixes and a full comment close-out ([#16](https://github.com/PyModel/pulse-agent/issues/16)) ([@elkaix](https://github.com/elkaix)) ([ef09909](https://github.com/PyModel/pulse-agent/commit/ef09909ebea69eb00edbe09ef8529675ca3bef1a))

## [0.4.0](https://github.com/PyModel/pulse-agent/compare/v0.3.0...v0.4.0) (2026-12-27)


### Added

* follow one PR through verified repairs and safe landing ([@elkaix](https://github.com/elkaix)) ([99fe21c](https://github.com/PyModel/pulse-agent/commit/99fe21c4deeb0eea9ef206ab8ab4b3db60174cd2))


### Documentation

* require Conventional Commit PR titles in AGENTS.md ([#12](https://github.com/PyModel/pulse-agent/issues/12)) ([@elkaix](https://github.com/elkaix)) ([174bf1a](https://github.com/PyModel/pulse-agent/commit/174bf1a9fd06a85baa16bee26d1df3ff382302de))

## [0.3.0](https://github.com/PyModel/pulse-agent/compare/v0.2.0...v0.3.0) (2026-12-27)


### Added

* look after open pull requests with pulse steward ([#7](https://github.com/PyModel/pulse-agent/issues/7)) ([@elkaix](https://github.com/elkaix)) ([9a1a9e7](https://github.com/PyModel/pulse-agent/commit/9a1a9e723541fc3583bd2ca0408545a26fe9cbe5))

## [0.2.0](https://github.com/PyModel/pulse-agent/compare/v0.1.0...v0.2.0) (2026-12-26)


### Added

* update global installs automatically ([#5](https://github.com/PyModel/pulse-agent/issues/5)) ([@elkaix](https://github.com/elkaix)) ([e8f1ab6](https://github.com/PyModel/pulse-agent/commit/e8f1ab67caa0c5f663d7e4dff8ae275ed5c0bdd3))

## 0.1.0 (2026-12-26)


### Added

* publish the package as @pymodel/pulse-agent ([@ghosti95](https://github.com/ghosti95)) ([21e555a](https://github.com/PyModel/pulse-agent/commit/21e555a7774a24e2cac547803ffb439f0bcee8ba))
* unify Node 24 toolchain, persistent PR worker, async MCP tasks, ACP/agy drivers, and CI self-hosting ([@ghosti95](https://github.com/ghosti95)) ([7f3eeaf](https://github.com/PyModel/pulse-agent/commit/7f3eeafc0ad6150afeb0b6b0a22219742440bd9e))


### Fixed

* **acp:** accept edits only from a turn that ends with end_turn ([@ghosti95](https://github.com/ghosti95)) ([0154881](https://github.com/PyModel/pulse-agent/commit/0154881e0ce5f3fc6996b0b645c96ce3ba6effaf))
* harden worktree, ACP, Shepherd session, MCP tasks, timeouts, and npm ci lockfile ([@ghosti95](https://github.com/ghosti95)) ([63c6730](https://github.com/PyModel/pulse-agent/commit/63c67308e0da0f64d9a5a42c7d9791d216915e8d))
* **repair:** never lose or corrupt uncommitted files during an isolated repair ([@ghosti95](https://github.com/ghosti95)) ([ddb2c93](https://github.com/PyModel/pulse-agent/commit/ddb2c9378fbaf6e759d62c3e769100aec3536a8f))

### Highlights of the first release

#### Added

- Universal CLI agent driver registry supporting built-in presets (`claude`, `codex`, `pi`, `opencode`, `omp`, `gemini`) and custom CLI drivers via `.pulse.yml` `agents:` or `--agent-cmd`.
- Stdio MCP server (`pulse mcp`) exposing local CI, history, PR status, and gate tools plus the `pulse://skill` resource, alongside self-contained setup export via `pulse integrate`.
- Native TypeScript approval gate engine (`src/pr/gate-engine.ts`, `src/pr/gate-repo.ts`) with full parity against `vendor/autonomous-pr/scripts/gate.py` and zero runtime Python dependency.
- Typed Shepherd worker bundle (`dist/shepherd-worker.js`) replacing inline `node --eval` execution, plus a plain-text runner and watch loop on pure Node 24. The interactive OpenTUI view was removed.
- Versioned (`schema_version: 1`) Zod-validated JSON/NDJSON CLI output and structured stderr error reporting across subcommands.
- Repository `knip.json` configuration and GitHub Actions CI workflow (`.github/workflows/ci.yml`).

#### Security & Hardening

- Enforced lexical symlink and regular-file containment (`src/core/fs-guard.ts`), bounded file and stdin reads, and Git control-file integrity hashing across both `--git-dir` and `--git-common-dir` (including linked worktrees and hooks).
- Scoped `pulse mcp` to allowed repository roots by default, disabled `--agent-cmd` unless explicitly opted in, prevented `.pulse.yml` from overriding built-in agent presets, and defaulted untrusted repo agents to disabled in read-only, PR, and MCP contexts.
- Expanded secret scrubbing across logs and structured errors, blocked unsafe environment overrides, and pinned GitHub CLI host and prompt settings.
- Hardened PR readiness verification, two-observation head pinning, single-attempt repair checks, and verified Git commit/push guards requiring explicit `--commit` / `--push` and `--fix-path`.

#### Fixed

- Tracked all subprocess-spawning MCP tools for clean shutdown teardown and propagated signal exit codes to NDJSON abort frames and interactive UI state.
- Disambiguated colliding CI workflow job names while evaluating protected-job and exclude filters against unqualified names, and preferred repository CI files over ambient CI environment variables.
- Isolated `dist/` cleanup into `scripts/clean-dist.mjs`, eliminated stray shebangs from split bundle chunks, and expanded typechecking (`tsconfig.typecheck.json`) across both `src/` and `tests/`.

#### Packaging & Maintenance

- Added package author metadata and removed the unused `execa` and `@opentui/core` dependencies.
- Trimmed packaged files to exclude vendored `.d.mts` declarations, vendored docs, and removed the legacy `docs/storm-patterns.md` file while shipping `.pulse.example.yml`.
- Extended `scripts/check-package.mjs` to enforce shebang exclusivity across all `dist/**/*.js` outputs, `skills/pulse/SKILL.md` version parity, and exclusion of forbidden vendored/legacy artifacts.
