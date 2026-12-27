# Look after open pull requests

`pulse steward` keeps open pull requests ready for review. It fixes failing checks, resolves merge conflicts, and handles review comments. It pushes verified changes as normal commits. This command never approves or merges a pull request.

```sh
pulse steward owner/repository --dry-run          # show the work and change nothing
pulse steward owner/repository --pr 123           # look at one pull request once
pulse steward owner/repository --watch            # look every two minutes until interrupted
```

It uses your GitHub CLI sign-in and the `claude` preset. Choose another agent with `--agent codex` or `--agent-cmd`. Any computer or CI job can run it, because its record is a comment on the pull request.

## Start and stop

Someone with write access writes one of these at the start of a normal pull request comment:

| Comment | Result |
| --- | --- |
| `/steward` | Start, start again after a stop with a fresh limit, or try unsolved problems again |
| `/steward stop` | Stop, even with more text after it. Later pushes do not start it again |
| `/steward` and a request | Start if needed and do what the request says |
| `/steward mute`, `/steward unmute` | Hide or show progress comments |

You can also add the `pulse-steward-watching` label to start, or remove it to stop. To keep Steward away from one pull request, put `<!-- pulse-steward-disable -->` in its description.

Steward ignores forks, authors without write access, and bots that are not in `bot_authors`.

## Settings

Add a `steward` section to `.pulse.yml` on the default branch. Pulse 0.2.0 and older reject a `.pulse.yml` with this section, so update Pulse everywhere first or use the skill file described below. Steward never reads settings from the pull request, so a pull request cannot change them.

```yaml
steward:
  start: manual
  setup: ["npm ci --ignore-scripts"]
  verify: ["npm run lint", "npm test"]
  regenerate:
    package-lock.json: npm install --package-lock-only --ignore-scripts
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `start` | `manual` | `off`, `manual` (only when asked), `on` (every eligible pull request), or `on-with-drafts` |
| `verify` | none | Required for repairs. Every command must pass on the candidate commit. The agent can try one more time after a failure |
| `setup` | none | Commands that run before `verify` |
| `regenerate` | none | The command that rebuilds a generated file after a conflict |
| `authors`, `exclude_authors` | everyone, nobody | Whose pull requests it works on |
| `bot_authors` | none | Bots it may help, such as `renovate[bot]`. With `start: on` it starts only after a check fails |
| `allow_auto_merge` | `false` | Start by itself on bot pull requests that have auto-merge on |
| `max_usd_per_pr` | `10` | Start no more work on a pull request after this cost |
| `max_rounds_per_pr` | `10` | Start no more work after this many agent rounds |
| `checks` | `true` | Fix failing checks |
| `bot_findings` | `true` | Handle review comments from bots, and their reviews that request changes |
| `reviewer_comments` | `true` | Handle review comments from people with write access |
| `reply_and_resolve` | `false` | Opt in to thread replies and resolution of findings on files changed by a verified fix |
| `update_branch` | `conflicts` | Merge the base branch on `conflicts`, also when `behind`, or `never`. GitHub reports a branch as behind only if branch rules require it to be up to date |
| `mute` | `false` | Always hide progress comments, whatever `/steward unmute` says |

Steward also gives the agent `AGENTS.md`, `CLAUDE.md`, and `.claude/skills/steward/SKILL.md` from the default branch. A `steward:` block in the front matter of that skill file works too. `.pulse.yml` wins when both set the same key.

Set at least one meaningful `steward.verify` command before first use or upgrade. Setup alone cannot authorize a repair. When work is available, a missing or empty verification plan fails even in `--dry-run`. Steward checks a clean checkout of the candidate. Choose commands that test the reported failure and the relevant suite. Passing these commands only proves what they test.

Only agents that report their cost count towards `max_usd_per_pr`, such as `claude`. For the others, rely on `max_rounds_per_pr`. A round that has started always finishes, so the final cost can pass the limit.

## What it does with each problem

- **Failing check:** it reads the log and fixes code that the pull request touches. A failure that looks random is run again once for each commit.
- **Conflict:** it merges the base branch and resolves the conflicts. It never pushes leftover conflict markers.
- For a small review request, it can change the code. By default it leaves review threads open without a reply.
- With `reply_and_resolve: true`, it can reply and resolve a finding after a verified push that changed the reviewed file. It leaves design questions open.
- **Anything else:** it says that a person is needed. It leaves that problem alone until someone comments `/steward`. If the agent itself crashes, the next look tries again, within `max_rounds_per_pr`.

It waits until all checks finish before it works on a failure. If GitHub refuses a reply or a rerun, it sends only that again, up to five times. It never forces a push. If somebody pushes during the work, it throws its own work away and starts from the new commit.

Before sending a reply and again before resolving a thread, Steward checks the current head and base commits, settings, permissions, stop requests and conversation. Edits to comments from read-only participants do not change the trusted review evidence. It applies the same checks on retries. It discards stale requests and legacy replies without evidence. Inspect the thread and request fresh work with `/steward` if needed.

GitHub cannot atomically compare those inputs when it resolves a thread. A reviewer or a push can still arrive between the final read and the mutation. Leave resolution off when that race is unacceptable.

## Run it in GitHub Actions

For unattended CI, use a dedicated GitHub App installation token scoped to this repository. Grant write access to Actions, contents, issues and pull requests, plus read access to checks and commit statuses.

GitHub reports a null [repository role](https://docs.github.com/en/graphql/reference/repos#repository) for an App. Before each push, rerun or review action, Steward requires explicit [permission to edit files and labels on that pull request](https://docs.github.com/en/graphql/reference/pulls#pullrequest). A missing role or a read-only user role blocks publication. Steward also checks the current thread permissions before replying or resolving. GitHub enforces the installation token’s permissions on each operation.

GitHub [suppresses recursive `push` workflows](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow) when a workflow uses `GITHUB_TOKEN`. The `pull_request` events `opened`, `synchronize` and `reopened` can create runs that [require approval by someone with write access](https://github.blog/changelog/2026-06-11-bot-created-pull-requests-can-run-workflows-if-approved/). For any token, confirm that required jobs actually ran and passed on the new commit before merging.

```yaml
name: Steward
on:
  issue_comment: { types: [created] }
  workflow_run: { workflows: [CI], types: [completed] }
  schedule: [{ cron: "*/30 * * * *" }]
permissions: {}
jobs:
  steward:
    if: github.event_name != 'issue_comment' || startsWith(github.event.comment.body, '/steward')
    concurrency: { group: steward }
    runs-on: ubuntu-latest
    timeout-minutes: 60
    steps:
      - uses: actions/create-github-app-token@acaece7d8da19e4b5d04e168913c70a76932682e # v3.5.0
        id: app
        with:
          client-id: ${{ vars.STEWARD_CLIENT_ID }}
          private-key: ${{ secrets.STEWARD_PRIVATE_KEY }}
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with: { node-version: 24 }
      - run: npm install --global @pymodel/pulse-agent @anthropic-ai/claude-code
      - run: pulse steward "$GITHUB_REPOSITORY" --max-usd 20
        env:
          GH_TOKEN: ${{ steps.app.outputs.token }}
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

These events run the workflow from the default branch, so a pull request cannot change it. Do not use `pull_request` for this workflow.

## Security

- **Protect the base branch.** Require an approval, dismiss old approvals after a push, and keep Steward's account off every bypass list. Steward has no code that approves, merges, or changes repository rules, but only branch rules can stop its commits from merging unreviewed.
- **`setup`, `verify`, and `regenerate` run code from the pull request.** Steward removes GitHub credentials and API keys from their environment, but that is no wall: they run as the same user as Steward, so hostile code could still find its GitHub token and your files. Use them only if you trust everyone with write access, and on a computer or CI runner that holds nothing else.
- **Only trusted text starts work.** The agent sees review comments and requests from people with write access and from bots. It also sees the title, description, and check logs. Any of these can try to mislead it, so review its commits like any other.
- **CI configuration is off limits.** Steward refuses agent changes to the configuration of common CI services, Git hooks, `.gitignore`, `.gitattributes`, `.pulse.yml`, and `POLICY.md`. A person must resolve conflicts in those files.
- Files in Git LFS stay pointers, because fetching them needs credentials.
- Failure comments include the end of your test output. Pulse removes known secret formats, but keep secrets out of test output.

## Results

Each line describes one pull request. `--output ndjson` prints the same as JSON.

| Status | Meaning |
| --- | --- |
| `skipped` | Steward does not work on this pull request |
| `watching` | Nothing to do |
| `waiting` | Checks are running, the run reached `--max-usd`, or the pull request changed during the work |
| `planned` | The work that `--dry-run` found |
| `pushed` | Git accepted the verified commit. This status gives no evidence that CI started or passed |
| `answered` | Replied or reran a job without a commit |
| `failed` | The work or a GitHub request failed. Without `--watch`, the exit code is `1` |
| `stopped` | Stopped by a person, a limit, or a closed pull request |
