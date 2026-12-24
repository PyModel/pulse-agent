# Contributing

## Development

Use the [build prerequisites](README.md#build-from-source) and a Git checkout. Run the full check before delivery.

```bash
bun install --frozen-lockfile --ignore-scripts
bun run verify
```

Use `bun run test` for the Pulse suite alone. Use a case-sensitive temporary filesystem for the full Shepherd matrix. Run these additional checks after changes to Shepherd.

```bash
cd vendor/pr-shepherd
pnpm run lint
pnpm run format:check
pnpm run typecheck
```

## Commit Conventions

- Format: `type(scope): description`
- Types: `feat`, `fix`, `refactor`, `docs`, `test`, `chore`, `perf`
