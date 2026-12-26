/* eslint-disable max-lines */
import { LOG_FILE_USAGE } from "./help-log-file-page.mts";
import { WATCH_STATUS_USAGE } from "./help-watch-status-page.mts";
import { DEFAULT_USAGE, ITERATE_USAGE, STACK_USAGE } from "./help-iterate-poll-pages.mts";

export const COMMAND_USAGE = {
  default: DEFAULT_USAGE,
  "apply merge": `pulse engine apply merge

Submit one SHA-guarded asynchronous merge or enqueue request with REST.
Rerun the same command to resume its persisted UUID. Pending and enqueued requests are not merged.
An enqueued result records that request's outcome; it does not confirm current queue membership.
An uncertain submission is never repeated automatically.

Usage:
  pulse engine apply merge [PR] --require-sha SHA --merge-action direct_merge|merge_queue|default
    [--method merge|squash|rebase] [--expected-stack JSON] --transport rest [--format text|json]

--require-sha <sha>             Full 40-character lowercase PR head SHA.
--merge-action <action>         direct_merge, merge_queue, or default.
--method <method>               Optional merge method, only for direct_merge.
--expected-stack <json>         Bind native stack number, baseRefName, and ordered prefix PRs/refs/head SHAs.
--transport rest               Required REST transport; repository rules are never bypassed.
--format text|json              Output format. Default: text.
--help, -h                     Print this help before validation or I/O.`,
  apply: `pulse engine apply

Apply review mutations, mark selected changed files as viewed, append a PR journal item, or record an external check blocker.

Usage:
  pulse engine apply merge [PR] --require-sha SHA --merge-action ACTION --transport rest
  pulse engine apply review [PR] [review-flags]
  pulse engine apply files [PR] [files...] [--tests] [--match REGEX]
  pulse engine apply journal [PR] <item> [--dry-run] [--format text|json]
  pulse engine apply journal [PR] --file <path> [--dry-run] [--format text|json]
  pulse engine apply check-blocker [PR] --check <name> --blocked-by <ref>
  pulse engine apply check-blocker [PR] --check <name> --clear
  pulse engine apply queue-removal [PR] --require-sha <head> --queue-commit <commit> --removed-at <unix>

Run 'pulse engine apply <merge|review|files|journal|check-blocker|queue-removal> --help' for command-specific details.
--help, -h                      Print this help and exit before GitHub I/O.`,

  "apply review": `pulse engine apply review

Apply user-directed GitHub review-state mutations after fixes. Supplied IDs are forwarded to GitHub;
GitHub accepts or rejects each mutation.

Usage:
  pulse engine apply review [PR] --reply-thread-ids A,B --message MSG
  pulse engine apply review [PR] --resolve-thread-ids A,B [--minimize-comment-ids X,Y]
                                  [--dismiss-review-ids Q] [--message MSG]
                                  [--require-sha SHA] [--format text|json]

Flags:
  --resolve-thread-ids <ids>      Comma-separated review thread IDs (PRRT_*) to resolve.
  --reply-thread-ids <ids>        Comma-separated review thread IDs to reply to.
  --minimize-comment-ids <ids>    Comma-separated issue/review comment IDs to minimize.
  --dismiss-review-ids <ids>      Comma-separated review IDs to dismiss.
  --message <text>                Reply/dismiss message. Required with reply or dismiss IDs.
  --require-sha <sha>             Wait for this full 40-character lowercase PR head SHA, or HEAD
                                  for this checkout's commit.
  --adopt-existing-replies        Generated durable-state commands only: count a thread whose last
                                  comment is already this exact Shepherd reply from you as replied
                                  instead of posting it again. Omit it to forward every reply ID.
  --format text|json              Output format. Default: text.

At least one action flag is required. Any other bare argument (a second PR, or IDs separated
by spaces instead of commas) exits 64.
--help, -h                      Print this help and exit before GitHub I/O.`,

  "apply files": `pulse engine apply files

Mark selected changed files as viewed.

Usage:
  pulse engine apply files [PR] [files...] [--tests] [--match REGEX]
                              [--format text|json]

Selectors:
  files...          Exact changed-file paths from the PR diff.
  --tests           Select changed test files.
  --match <regex>   Select changed files whose paths match a case-insensitive JavaScript regex.
                    May be repeated.
--help, -h                      Print this help and exit before GitHub I/O.`,

  "apply journal": `pulse engine apply journal

Append a list item to the Shepherd Journal details block of a PR body.

Usage:
  pulse engine apply journal [PR] <item> [--dry-run] [--format text|json]
  pulse engine apply journal [PR] --file <path> [--dry-run] [--format text|json]
  pulse engine apply journal [PR] --file - [--dry-run] [--format text|json]

PR may be a number or GitHub pull request URL. An item must start with '- ' followed by text.
Use --file to read an item from a file, or --file - to read it from stdin. Exactly one item source
is required. --dry-run previews the resulting body without writing it.
--help, -h                      Print this help and exit before GitHub I/O.`,

  "apply check-blocker": `pulse engine apply check-blocker

Record that a failing check is blocked on an external pull request or issue, or clear that record.
While the blocker is open, iterate waits instead of treating that check as agent work.

Usage:
  pulse engine apply check-blocker [PR] --check <name> --blocked-by <ref> [--format text|json]
  pulse engine apply check-blocker [PR] --check <name> --clear [--format text|json]

\`--check\` is the exact check name. \`--blocked-by\` accepts:
  https://github.com/owner/repo/pull/N
  https://github.com/owner/repo/issues/N
  owner/repo#N
  issue:owner/repo#N

\`--clear\` removes that check's record and leaves other checks alone.
--help, -h                      Print this help and exit before any I/O.`,

  "apply queue-removal": `pulse engine apply queue-removal

Acknowledge one current CI-driven merge-queue removal for a native-stack PR.
This writes local state only after a fresh GitHub read confirms the supplied head,
queue commit, and removal timestamp still identify the current removal.

Usage:
  pulse engine apply queue-removal [PR] --require-sha <head> --queue-commit <commit> --removed-at <unix>

--require-sha <sha>       Full 40-character lowercase PR head SHA observed with the failure.
--queue-commit <sha>      Full 40-character lowercase synthetic merge-group commit SHA.
--removed-at <unix>       Removal time in Unix seconds.
--format text|json        Output format. Default: text.
--help, -h                Print this help and exit before any I/O.`,

  suggest: `pulse engine suggest

Build an ordered list of patches and commit instructions from GitHub review suggestions.
The command does not edit files or mutate git history.

Usage:
  pulse engine suggest [PR]
    --thread-id ID --message MSG [--description DESC]
    [--thread-id ID --message MSG [--description DESC] ...]
    [--format text|json]

Each --thread-id starts a suggestion group. Its following --message and optional --description
belong to that suggestion. Groups are validated and returned in command-line order.

The current branch must match the PR head ref. Local HEAD may equal or descend from the PR head;
every generated patch is dry-run in order with git apply --check before output.
--help, -h                      Print this help and exit before GitHub, git, config, or log I/O.`,

  show: `pulse engine show

Print review items again by ID, with full uncapped bodies. Use it when a tool display cut an
earlier result: the IDs are still in that result's ## Instructions.
Read-only: it changes nothing on GitHub and does not affect what a later run shows.

Usage:
  pulse engine show [PR] --ids A,B [--format text|json]

--ids <A,B>               1 to 100 comma-separated thread, review, or comment IDs from one PR.
                          If this output is cut too, pass fewer IDs per command.
--format text|json        Output format. Default: text.
--help, -h                Print this help and exit before any I/O.

Exits 0 when every ID was found, and 69 when any was not; the found items still print.`,

  admin: `pulse engine admin

Administrative state and diagnostics commands.

Usage:
  pulse engine admin clean <pr|stack|branch|current|repo|all> [value] [flags]
  pulse engine admin log-file [--format text|json]
  pulse engine admin watch-status <PR> [--format text|json]

Run 'pulse engine admin <clean|log-file|watch-status> --help' for command-specific details.
--help, -h                      Print this help and exit before any I/O.`,

  "admin clean": `pulse engine admin clean

Remove pr-shepherd state files from PR_SHEPHERD_STATE_DIR.

Usage:
  pulse engine admin clean pr [number] [--merge-request] [--dry-run] [--force] [--format text|json]
  pulse engine admin clean stack <number> [--dry-run] [--format text|json]
  pulse engine admin clean branch [name] [--merge-request] [--dry-run] [--force] [--format text|json]
  pulse engine admin clean current [--merge-request] [--dry-run] [--force] [--format text|json]
  pulse engine admin clean repo [--dry-run] [--format text|json]
  pulse engine admin clean all [--dry-run] [--format text|json]

Variants remove state for one PR, branch, current branch, repository, or all repositories.
Use --dry-run to preview paths without removing them. A real run first moves state
written under an older casing of a repository name into the lowercase path; a dry run
moves nothing, writes no debug log, and lists those folders instead.
Each PR's state is removed under its merge-request lock. When any of those locks is
busy, clean exits with an error and removes nothing; rerun it once that request settles.
Use --force (pr, branch or current only) to remove one PR's state without its lock, only
when a crashed process left that lock behind.
Use --merge-request (pr, branch or current only) to remove just that PR's apply merge
request record (merge-async*.json), under the same lock; the READY receipt and seen
markers stay, so a rerun of apply merge needs no new ready delay. With --force it also
removes that PR's merge-request lock, and it refuses a symlinked PR state directory.
When CLAUDE_CODE_REMOTE=true, state is the durable copy under the git common directory.
--help, -h                      Print this help and exit before any cleanup.`,

  "admin log-file": LOG_FILE_USAGE,

  "admin watch-status": WATCH_STATUS_USAGE,

  iterate: ITERATE_USAGE,

  stack: STACK_USAGE,

  "journal extract": `pulse engine journal extract

Extract one visible, structurally valid Shepherd Journal from a local PR-body file.
This command performs no GitHub, configuration, or log I/O.

Usage:
  pulse engine journal extract --body-file <path>

The output is exactly one JSON line: the typed result from extractShepherdJournal.
Malformed or unrecognized journal content is returned as {"ok":false,...} with exit code 0.
On POSIX, the final body-file path entry must be a readable regular file in a trusted parent directory;
symlinks, FIFOs, devices, and unreadable paths exit 66. Unsupported platforms fail closed with exit 66.
--help, -h                      Print this help and exit before any I/O.`,

  "subscriptions prune": `pulse engine subscriptions prune

Delete the account's gh event subscriptions on merged or closed pull requests, whoever created them
and whatever their event types. Subscriptions on open pull requests, on pull requests this account
cannot read, and on anything that is not a pull request are kept. Reads pull request state with the
configured GitHub transport and deletes with 'gh event subscription delete'.

Usage:
  pulse engine subscriptions prune [owner|owner/repo] [--format text|json] [--transport auto|graphql|rest]

Scope:
  (none)       Every subscription on the account.
  owner        Every repository under that user or organization.
  owner/repo   One repository.
  Owner and repository names match case-insensitively. A URL or any other form exits 64.

Flags:
  --format text|json   Output format. Default: text.
  --transport <mode>   GitHub transport for the pull request state read.

Output: each deleted subscription (id, repository, PR) and the number kept. A subscription that
could not be deleted is listed as failed; gh unavailable or failing to list exits 69.

Only one prune runs per state directory. While another holds the lock (a file in the root of the state
directory), this one lists and deletes nothing, prints "another subscriptions prune is running
(pid N)" (JSON: {"busy":true,"pid":N}), and exits 75. A lock left by a dead process is taken over.
--help, -h                      Print this help and exit before any I/O.`,

  playbook: `pulse engine playbook

Print a playbook named by a playbook pointer in the output's ## Instructions. Playbooks ship with the
package, so this works without the pr-shepherd skill installed. With no name, lists every playbook.
This command performs no GitHub, git, or log I/O.

Usage:
  pulse engine playbook [name] [--format text|json]

Flags:
  --format text|json   Markdown text (default) or one JSON line: {"name","content"} or {"playbooks":[...]}.

The name is case-insensitive; spaces and hyphens are equivalent ("Triage loop" and triage-loop match).
Unknown names exit 64 and list the available playbooks.
--help, -h                      Print this help and exit before any I/O.`,
} as const;
