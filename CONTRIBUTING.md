# Contributing

## Development

Use the [build prerequisites](README.md#build-from-source) and a Git checkout. Run the full check before delivery.

```bash
bun install --frozen-lockfile --ignore-scripts
bun run verify
```

Use `bun run test` for the Pulse suite alone. Use a case-sensitive temporary filesystem for the full Shepherd matrix. The full check includes Shepherd lint, formatting and type checks. Run them separately during development with the command below.

```bash
bun run check:pr
```

## Commit Conventions

- Format: `type(scope): description`
- Types: `feat`, `fix`, `refactor`, `docs`, `test`, `chore`, `perf`
