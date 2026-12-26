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

A squash merge takes the pull request title, so write that title in the same format.

## Releases

Versions run 0.1.0, 0.2.0, 0.3.0 and so on. Every release raises the minor version, whatever the commit types. The version stays below 1.0.0.

1. A push to `main` with a `feat`, `fix`, `perf`, `security`, `refactor` or `docs` commit opens or updates one release pull request. `pymodel-release-bot` writes the version and `CHANGELOG.md`, with each author credited. Never edit either by hand.
2. Merge that pull request to release. The workflow tags the commit, runs `npm run verify`, installs the packed tarball in an empty project, and starts it.
3. The GitHub release goes public with the tarball, its checksum and thanks to the authors, reviewers and issue reporters. The same tarball is then staged on npm, where nobody can install it yet.
4. Approve the staged version with your security key. Check that it is the release you merged, because installed copies update themselves to it three days later.

```bash
npm stage list @pymodel/pulse-agent
npm stage approve STAGE_ID
```

If a job fails, fix the cause and rerun the failed jobs. The release stays a draft until its package passes. A finished step is safe to repeat, except that rerunning the npm job before you approve stages the version again.

To stop a bad release from spreading, deprecate it or move the `latest` tag back. Copies that have not updated yet then skip it. Copies that already have it need a newer release.

```bash
npm deprecate @pymodel/pulse-agent@VERSION "Reason"
npm dist-tag add @pymodel/pulse-agent@PREVIOUS_VERSION latest
```

Automatic updates accept only packages signed by `release.yml` on `main`. If you rename that workflow, that branch or this repository, change `RELEASE_SIGNER` in `src/update.ts` one release earlier.

### One-time setup

- Give this repository access to the `pymodel-release-bot` installation, the `RELEASE_BOT_PRIVATE_KEY` organization secret and the `RELEASE_BOT_CLIENT_ID` organization variable. Without them, the workflow uses `GITHUB_TOKEN` and warns.
- npm accepts a trusted publisher only for an existing package, so the npm job of the first release fails. Publish that release once by hand, add the publisher, then rerun the job:

```bash
npm publish https://github.com/PyModel/pulse-agent/releases/download/v0.1.0/pymodel-pulse-agent-0.1.0.tgz --access public
npm trust github @pymodel/pulse-agent --repo PyModel/pulse-agent --file release.yml --env npm --allow-stage-publish
```
