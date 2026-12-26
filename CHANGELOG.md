# Changelog

## [Unreleased]

### Added

- Universal CLI agent driver registry supporting built-in presets (`claude`, `codex`, `pi`, `opencode`, `omp`, `gemini`) and custom CLI drivers via `.pulse.yml` `agents:` or `--agent-cmd`.
- Stdio MCP server (`pulse mcp`) exposing local CI, history, PR status, and gate tools plus the `pulse://skill` resource, alongside self-contained setup export via `pulse integrate`.
- Native TypeScript approval gate engine (`src/pr/gate-engine.ts`, `src/pr/gate-repo.ts`) with full parity against `vendor/autonomous-pr/scripts/gate.py` and zero runtime Python dependency.
- Typed Shepherd worker bundle (`dist/shepherd-worker.js`) replacing inline `node --eval` execution, plus pure Node 24 plain-text runner and watch loop with lazy OpenTUI loading.
- Versioned (`schema_version: 1`) Zod-validated JSON/NDJSON CLI output and structured stderr error reporting across subcommands.
- Repository `knip.json` configuration and GitHub Actions CI workflow (`.github/workflows/ci.yml`).

### Security & Hardening

- Enforced lexical symlink and regular-file containment (`src/core/fs-guard.ts`), bounded file and stdin reads, and Git control-file integrity hashing across both `--git-dir` and `--git-common-dir` (including linked worktrees and hooks).
- Scoped `pulse mcp` to allowed repository roots by default, disabled `--agent-cmd` unless explicitly opted in, prevented `.pulse.yml` from overriding built-in agent presets, and defaulted untrusted repo agents to disabled in read-only, PR, and MCP contexts.
- Expanded secret scrubbing across logs and structured errors, blocked unsafe environment overrides, and pinned GitHub CLI host and prompt settings.
- Hardened PR readiness verification, two-observation head pinning, single-attempt repair checks, and verified Git commit/push guards requiring explicit `--commit` / `--push` and `--fix-path`.

### Fixed

- Tracked all subprocess-spawning MCP tools for clean shutdown teardown and propagated signal exit codes to NDJSON abort frames and interactive UI state.
- Disambiguated colliding CI workflow job names while evaluating protected-job and exclude filters against unqualified names, and preferred repository CI files over ambient CI environment variables.
- Isolated `dist/` cleanup into `scripts/clean-dist.mjs`, eliminated stray shebangs from split bundle chunks, and expanded typechecking (`tsconfig.typecheck.json`) across both `src/` and `tests/`.

### Packaging & Maintenance

- Added package author metadata, moved `@opentui/core` to `optionalDependencies`, removed unused `execa`, and bumped `@types/node` to `^24.0.0`.
- Trimmed packaged files to exclude vendored `.d.mts` declarations, vendored docs, and removed the legacy `docs/storm-patterns.md` file while shipping `.pulse.example.yml`.
- Extended `scripts/check-package.mjs` to enforce shebang exclusivity across all `dist/**/*.js` outputs, `skills/pulse/SKILL.md` version parity, and exclusion of forbidden vendored/legacy artifacts.

## [0.1.0] - 2024

- Initial release.
