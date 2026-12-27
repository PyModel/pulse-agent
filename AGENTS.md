# Repository rules

## Commits, pull requests, and releases

- Start every commit subject and pull request title with a Conventional Commit prefix: `type: description` or `type(scope): description`.
- Keep pull request titles in that format. Squash merges on `main` use the pull request title as the commit subject, and `release-please` parses only the subject line (not commit bullets in the squash body).
- Use a user-facing type (`feat`, `fix`, `perf`, `security`, `refactor`, or `docs`) whenever a change should open or update the `chore(main): release X.Y.Z` pull request. Hidden types (`build`, `chore`, `ci`, `test`) skip releases per [`release-please-config.json`](release-please-config.json).
- Release by merging the generated `chore(main): release X.Y.Z` pull request. Leave version bumps and `CHANGELOG.md` to `release-please`; merging that pull request runs verification, publishes the GitHub release, and publishes to npm via [`.github/workflows/release.yml`](.github/workflows/release.yml).
- When a merged pull request missed its Conventional Commit prefix and belongs in the next release, add a `BEGIN_COMMIT_OVERRIDE` / `END_COMMIT_OVERRIDE` block to that merged pull request's body and run `.github/workflows/release.yml` via `workflow_dispatch` on `main`.

## References

- Build, test, and release procedures: [`CONTRIBUTING.md`](CONTRIBUTING.md).
- PR engine workspace invariants when editing `packages/pr-engine/**`: [`packages/pr-engine/AGENTS.md`](packages/pr-engine/AGENTS.md).
