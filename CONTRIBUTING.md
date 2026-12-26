# Contributing

## Development

Use the [build prerequisites](README.md#get-started) (Node.js 24+, Git, and Bash). Run the full check before delivery.

```bash
npm ci --ignore-scripts
npm run verify
```

Run `npm run build:engine` before focused tests. Use `npm run test` for the Pulse suite alone. Use a case-sensitive temporary filesystem for all filesystem test cases. The full check includes PR engine lint, formatting and type checks. Run them separately during development with the command below.

```bash
npm run check:pr
```

The private `packages/pr-engine` workspace and Pulse share a single root `package-lock.json`. Run `npm run build` at the repository root. Run `npm run test:pr` for the PR engine suite. Run `npm run test:evals` for the offline scenarios.

## Commit Conventions

- Format: `type(scope): description`
- Types: `feat`, `fix`, `refactor`, `docs`, `test`, `chore`, `perf`
