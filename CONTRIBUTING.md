# Contributing

## Development

Use the [build prerequisites](README.md#get-started) and Python 3 for the gate reference. Run the full check before delivery.

```bash
bun install --frozen-lockfile --ignore-scripts
bun run verify
```

Run `bun run build:engine` before focused tests. Use `bun run test` for the Pulse suite alone. Use a case-sensitive temporary filesystem for all filesystem test cases. The full check includes PR engine lint, formatting and type checks. Run them separately during development with the command below.

```bash
bun run check:pr
```

The private `packages/pr-engine` workspace and Pulse share a single Bun lockfile. Run `bun run build` at the repository root. Run `bun run test:pr` for the PR engine and approval reference suites. Run `bun run test:evals` for the offline scenarios.

## Commit Conventions

- Format: `type(scope): description`
- Types: `feat`, `fix`, `refactor`, `docs`, `test`, `chore`, `perf`
