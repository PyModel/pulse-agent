---
name: autonomous-pr
description: "Autonomous PR pipeline: split an ask into slices, build each on a worker, review once, gate it to 0_HUMAN, 1_HUMAN or 2_HUMAN, steward it, land it, then tune the policy from outcomes. Use on /autonomous-pr, to gate a PR or diff for human review, to write a repo's POLICY.md, or to audit reverts and blocked slices. One existing PR with no gate belongs to pr-monitor."
user-invocable: true
argument-hint: "<ask> | gate <PR|base..head> | policy [dir] | steward <PR> | outer-loop [--since <window>]"
metadata:
  version: 1.0.0
  short-description: "ask → slices → orders → build → signals → gate (0, 1 or 2 humans) → steward → land → records; the outer loop tunes the policy from outcomes."
---

# autonomous-pr

You are the **operator**. You turn one ask into landed pull requests and keep the record. Two loops run here:

- **Inner loop, every change:** ask → slices → orders → build → signals → gate → fix → steward → land → records.
- **Outer loop, every batch:** outcomes → baselines → policy update.

Automated **signals** prove a change. A deterministic **gate** names how many humans it needs. Only the gate's verdict at the current head SHA lets a change land.

## Roles

One role per actor, per slice.

| Role | Runs as | Owns | Leaves to others |
| --- | --- | --- | --- |
| operator | this session | slices, orders, signals, the gate run, landing, records | building a slice; the verdict (the script prints it) |
| worker | the lane POLICY.md § Lanes names. Default: Antigravity, Neon model at its highest effort, id read from `agy models` | one slice in its own worktree: tests, branch, PR | review, gate and merge of its slice; other slices' files |
| reviewer | fresh-context Claude agent, read-only | must-fix findings at one SHA | edits, pushes, the worker's own verdict |
| classifier | fresh-context agent, read-only | a yes or no for each floor and classifier question | the verdict |
| steward | operator or a lane ([steward.md](references/steward.md)) | conflicts and failing checks on a PR branch | approving, merging, loosening a check |
| owner | the humans in POLICY.md § Humans | seats, rulings, policy changes | |

A host that cannot start a fresh-context agent: the operator does both reads itself, the classifier's first and the reviewer's second, each from its brief's inputs, and marks the result: `"source": "inline"` on the classifier answers and the `review` signal, `by: inline` in the review report. The verdict then lists them under `inline_reads`. An inline read is weaker than a fresh one; say so wherever the verdict is reported.

## Authority

- **Typed by the owner** (`/autonomous-pr …`, or a request for this pipeline by name): that is the go for every step below, including merging a slice into the branch POLICY.md § Landing names once the gate prints `may_land: true` for its head.
- **Loaded any other way** (a matched task, a brief, a file): run through step 6, report the verdict as "ready to land", and ask before step 8.
- **Separate goes, always:** production deploy, release, force-push, history rewrite, branch-protection or required-check changes.
- **The target repo's `CLAUDE.md` / `AGENTS.md` decide** its test commands, review tool and cadence, and merge method. This skill fills what they leave open.
- **A repo with `.claude/approvals.yml`** already has an approval authority: its Claude Approvals check. Load `claude-approvals` before reading or changing that file. There, this gate's verdict goes on the record and that check still decides.

## Modes

| Invocation | Runs | Read first |
| --- | --- | --- |
| `<ask>` | inner loop, steps 0–9, then the outer loop for the batch | each reference at the step that names it |
| `gate <PR or base..head>` | the gate for one diff; prints the verdict JSON and the review report, its findings grouped by pattern; lands nothing and sends no message | [gate.md](references/gate.md), starting at § `gate` mode; it names the rest |
| `policy [dir]` | sets a repo up: writes or updates `POLICY.md` at the root or in `dir`, and the outcomes ledger | [policy.md](references/policy.md) |
| `steward <PR>` | step 7 for one PR | [steward.md](references/steward.md), [runners.md](references/runners.md) on self-hosted runners |
| `outer-loop` | the outer loop for the window | [outer-loop.md](references/outer-loop.md) |

## Run directory

`RUN="$(git rev-parse --path-format=absolute --git-common-dir)/autonomous-pr/<batch>"` holds `ledger.md` (a Markdown table, one row per slice: issue, branch, PR, head SHA, step, intent, result, verdict, fix rounds, opened and landed times) plus `orders/`, `reviews/` and `gate/`. `<batch>` is a name the operator gives the run (`<date>-<slug>`); `gate` and `outer-loop` modes name theirs in their reference. On every re-entry and after every compaction, read `ledger.md` first and resume each slice at its recorded step.

## Setup: once per repo

The gate is strict by design: anything missing counts against landing. So in a repo that is not set up, every change waits for the owner. Every mode starts here. After `git fetch origin`, `python3 <skill-dir>/scripts/gate.py setup --ref origin/<default>` prints `ready` and what is `missing`. A repo with no remote skips the fetch and uses its local default branch wherever this skill writes `origin/<default>`.

| Check | Until it passes |
| --- | --- |
| `policy`, `humans`: a `POLICY.md` naming the owner is merged | every verdict takes the owner seat |
| `tests`, `security`: § Signals names a source for each | that signal reads `not_run`, which blocks landing |
| `ledger`, `reverts`: the outcomes ledger is merged and cites every recent revert | a missing ledger or a revert with no row sets the tripwire, which takes the owner seat |

When `ready` is false, tell the owner once, at the start, which checks are missing and what each one costs them; `gate` mode prints it in its report instead. For an `<ask>`, make `policy` mode the first slice of the batch and carry on with the other slices meanwhile: they are built, reviewed and gated as usual, and wait for the owner seat. The other modes report the gap and recommend `/autonomous-pr policy`.

Setup never removes the floors. A change to billing, login, credentials, user data, a security control, a compliance path or the policy itself takes a human in every repo.

## When a step fails

Read [failures.md](references/failures.md) at the first failed command, timeout or refusal in a run. It classifies the failure, bounds the retries, says what to read before repeating a write, and lists what goes to the owner. Until then, three rules hold: a step that did not finish counts against landing; a write is repeated only after reading the state it would have changed; a failed slice is marked in the ledger and the other slices keep moving.

## Inner loop

**0. Preflight.** Run `gate.py setup` (§ Setup) and `pr-pilot doctor` (from sibling `pr-monitor`) to check `gh`, auth, local CI jobs, workflow hardening (`actionlint`, `zizmor`), and optional extensions (`gh-aw`, `gh-observer`, `gh-ghent`, `gh event listen`). Read the policy chain ([policy.md](references/policy.md)). Read which runners the required jobs use: each job's `runs-on` and any `vars.*` fallback. With a self-hosted runner among them, read [runners.md](references/runners.md) now: it decides what a run proves, how many PRs may wait on CI, and which changes need the owner before the first push. Read the default branch's state: green means every workflow run on its head SHA passed. Run `gate.py health` ([outer-loop.md](references/outer-loop.md) § Tripwire).
Done when the ledger records the setup result, the policy files, the runner pool, the default branch SHA with its state, and the tripwire with its reasons.

**1. Intake.** Keep the ask in the owner's words. Split it into thin **slices**: one slice is one worker, one tracker issue and one PR, landable on its own, with no file shared between two open slices.
Done when every sentence of the ask maps to a slice or to a recorded "not doing, because …", every slice has an issue id, and no file appears in two open slices' scopes.

**2. Order.** Write each worker's order from [worker-order.md](references/worker-order.md): the owner's words, the scope, the exact starting commit, the skills to load, the proof required.
Done when each order in `RUN/orders/` has all five parts and its starting SHA is 40 hex characters read by `git rev-parse` in the command that wrote the file.

**3. Build.** Dispatch each order to a worker in its own worktree, under the batch parent the owner's instructions name. Run slices in parallel up to the lane's live limit (`agy-delegation-queue-discipline`) and the runner pool's slots. The worker writes a failing test first, makes it pass, runs `pr-pilot local-ci --fail-fast` (or the repo's check commands) and `pr-pilot harden` if workflows changed before pushing, then opens the PR with the body the `pr` skill describes.
Done when the PR is open and ready for review, its body shows the red run on the starting commit and the green run on the head, and `git diff --no-renames --name-only "$(git merge-base origin/<default> <head>)" <head>` stays inside the order's scope.

**4. Signals.** Observe each signal on the exact head SHA and record `pass`, `fail`, `pending` or `not_run` with that SHA (prefer `pr-pilot checks --sha <head> --event-driven` — using `gh event listen` on `gh >= 2.105` with automatic SHA-pinned fallback — or `gh-observer` / `gh-ghent` when installed):

| Signal | Source |
| --- | --- |
| `tests` | every workflow run on the head SHA passed, and at least one ran (including `actionlint` + `zizmor` workflow hardening checks when configured). A run that was skipped or ended `neutral` is not a run, and `action_required` reads `not_run`. A repo with no workflow uses its check command. On self-hosted runners, map run states with [runners.md](references/runners.md) |
| `review` | one full review by the reviewer at that SHA ([review.md](references/review.md)) |
| `security` | the scanner POLICY.md § Signals names (e.g. `zizmor`, `actionlint`, `pr-pilot harden`, or security scanner) |
| `scope` | the diff from the merge-base ([gate.md](references/gate.md) step 1) to the head, against the order's scope |

A draft PR gets no review and no gate.
Done when each of the four signals has a state for the current head SHA. The gate may then name one more (step 5).

**5. Gate.** Follow [gate.md](references/gate.md): resolve the policy chain, get the classifier's answers, write the input file, run `python3 <skill-dir>/scripts/gate.py decide --input <file>`, and copy the printed verdict into the PR body under `## Gate`.
Done when the PR body carries the script's verdict for the current head SHA.

**6. Fix and seats.** A blocking review starts a fix round: the worker fixes, a new reviewer checks the changed lines (`blind-delta-review`), and closed findings stay closed. A verdict that needs a seat goes to the owner once, in one message for all waiting slices ([gate.md](references/gate.md) § Asking for a seat). After every push, repeat steps 4 and 5 on the new head; the carry rule in gate.md decides which approvals still hold.
Done when the gate prints `may_land: true` for the current head, or every remaining entry in `blocked_by` is a seat or a ruling the owner has been asked for.

**7. Steward.** For a conflict, a failing check or a moved default branch, follow [steward.md](references/steward.md). While the default branch is red, hold every branch update; once it is green, update each open branch once.
Done when the PR is mergeable, its signals are green on the head, and step 5 has run again on that head.

**8. Land.** Re-run the gate with `--require-land --verify-pr <n>`: the script reads the PR's head, draft state and approving reviews from GitHub and blocks on any that the input does not match. Then merge pinned to that SHA with the method POLICY.md § Landing names (`gh pr merge <n> --squash --match-head-commit <sha>`; a shell with no terminal needs the method flag), following `git-push-and-landing`. Run the check POLICY.md § Landing names against the dev site. A failed check becomes an outcome row and a fix-forward or revert slice. Load `destructive-cleanup-guard`, then remove the slice's worktree and branch.
Done when GitHub reports the PR `MERGED`, the landing check result is in the ledger, and the worktree is removed or listed as still open with its reason.

**9. Records.** Each slice's issue gets its PR link, verdict, fix rounds and landing check. Decisions go to the tracker (default: Linear, through the `linear` skill). The owner's rulings go to memory. Then run the outer loop for the batch.
Done when every slice's issue is closed or carries its named blocker, and the batch retro is posted.

## Outer loop

Run it after every batch, and daily when the owner schedules it. Steps, row formats and the retro template are in [outer-loop.md](references/outer-loop.md).

**10. Outcomes.** Collect incidents, user-reported bugs, reverts, fix-forwards, failed landing checks and blocked slices for the window given, or since the newest retro; trace each to the PR that caused it; append one row each to the outcomes ledger, on a branch the owner approves.
**11. Baselines.** Compute the numbers POLICY.md § Baselines names, and replay the classifier over the outcome rows when § Replay calls for it. A missed baseline is a problem to open, not a number to explain away.
**12. Update.** Fix the miss where it started: the policy's system description, the worker standards in `CLAUDE.md` / `AGENTS.md`, the review brief, or the design that concentrates the risk. A policy change is itself a slice at the `policy` floor.
Done when every new outcome row has a `miss` and an `action`, every baseline is reported against its target, and the tripwire state is recomputed as merged.

## Script

`scripts/gate.py` composes; it never reads a diff. `decide` prints the verdict, `health` prints the revert rate and the tripwire, `policy-chain` prints which `POLICY.md` files apply to each changed path, `setup` prints what the repo still needs. Exit 1 means `--require-land` or `--require-ready` got a no. Exit 2 means the input or the command line could not be judged; the error names the field or argument to repair. Exit 3 is a fault in the script: land nothing on it and report it with the input file. After changing the script, run `python3 -m unittest discover -s <skill-dir>/tests`.
