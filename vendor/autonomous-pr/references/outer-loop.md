# Outer loop: check that quality holds

The inner loop decides one change. The outer loop checks, from what happened after landing, that those decisions were right, and corrects the policy for the next change. Judge by **outcomes**: facts with one source of truth (a revert happened, a user hit a bug). Review comments are opinions; they are neither consistent nor complete enough to measure against.

## Outcomes

Collect for the window given, or since the newest retro in the run folders. In `outer-loop` mode, `RUN` is the audited batch's folder, or `outer-<date>` when the window spans several batches or none. Run `gate.py setup` first and report what is `missing`.

| Kind | Where to find it |
| --- | --- |
| `incident` | anything that hurt users, traced to the change that caused it |
| `user_issue` | bugs users reported: tracker issues labelled as bugs, public issues with several reports |
| `revert` | every one: `gate.py health` lists them from the default branch history |
| `fix_forward` | a landed change whose purpose was to repair a regression from an earlier landing |
| `landing_check_fail` | a failed POLICY.md § Landing check, from the run ledgers |
| `blocked_slice` | a slice that spent its two fix rounds ([review.md](review.md)), that the steward could not clear, or that the owner rejected |

Trace each to the PR that caused it, then append one line to the ledger POLICY.md § Outcomes names. The ledger takes the `policy` floor, so append on a branch (`chore/outcomes-<date>`) and deliver it as a slice for the owner seat: the tripwire reads the ledger as merged.

```json
{"id": "O7", "date": "2026-12-09", "kind": "revert", "pr": "131", "cause_pr": "118", "cause_sha": "<40-hex>", "revert_sha": "<40-hex or null>", "class_at_merge": 0, "miss": "classifier", "status": "open", "action": "add a floor kind for the startup path", "issue": "<tracker id>"}
```

- `date`: the day the outcome happened. `issue`: the tracker issue that carries the action; the slice's own issue when no new one is opened.
- `cause_sha`: the causing change as it landed on the default branch; for a slice that never landed, its head. A `blocked_slice` is its own cause: `pr` and `cause_pr` are the same.
- `class_at_merge`: the verdict class the causing PR landed with (`0`, `1`, `2`), or `null` for a slice that never landed. Every row carries the key: the script refuses a ledger with a row that lacks it.
- `miss`: where it should have been caught. `classifier` (the gate asked for too few humans), `review` (the signal was green and the defect shipped), `tests` (no test could see it), `standards` (an unclear order or standard caused the rounds), `design` (risk concentrated where a small change can break much), `none` (nothing to change, for example a false revert match, or a slice blocked by the runner pool). When two fit, name the earliest check that could have caught it: `tests`, then `review`, then `classifier`. A slice the owner rejected is `standards`: the order missed what they wanted.
- `action`: the change planned in § Update, written when the row is. `status`: `open` until that change has landed.

Done when every item found has a row on the ledger branch, every revert `health` lists is cited by a row's `revert_sha`, no row lacks `cause_pr` without a stated reason, and the owner has been asked for the seat. A blocked slice the owner has not seen goes in the same message.

## Tripwire

`python3 <skill-dir>/scripts/gate.py health --ref origin/<default> --since "<window>" --outcomes <ledger path>` prints the revert rate and `tripwire`, from the history and the ledger as merged. Leave `--ref` out to preview a ledger edit in the working tree. Add `--max-per-1000 <N> --min-merges <M>` when POLICY.md § Baselines has a revert-rate row. `--since` defaults to `"30 days ago"`. Give `--since` and `--until` a full timestamp or a relative window such as `"30 days ago"`; git reads a bare date with the current time of day.

The tripwire is set while any of these holds:

- the ledger `--outcomes` names is not found;
- an outcome from a `0_HUMAN` landing is `open`;
- a revert on the default branch has no outcome row;
- the revert rate is above the baseline, once the window holds enough landed changes to judge.

While it is set, the gate gives every change the owner seat. It clears by removing its reasons: land the row that records the revert, land the action and close the row, or bring the rate back under the target. Recording a revert of a `0_HUMAN` landing swaps one reason for another: the tripwire stays set until that row's action lands and the row is closed. Closing a row edits the ledger, which takes the `policy` floor, so the owner sees every clear.

## Baselines

Report each number POLICY.md § Baselines names against its target:

| Metric | How |
| --- | --- |
| reverts per 1,000 landed changes | `health`: `per_1000`, with `merged` beside it. `merged` counts every first-parent commit in the window, reverts included |
| open outcomes from 0_HUMAN landings; reverts with no row | `health`: `open_zero_human_outcomes`, `unrecorded_reverts` |
| review rounds, 95th percentile | fix rounds per landed slice, from the run ledgers |
| time to land, median | PR opened to merged: `gh pr list --state merged --json createdAt,mergedAt`, or the run ledgers' opened and landed times where there is no GitHub history |
| share landed at 0, 1 and 2 humans | the `## Gate` block of each merged PR, or the run ledgers' verdict column |
| classifier recall; clean sample still at 0_HUMAN | § Replay |

A missed baseline opens a problem: find the outcome rows behind it and take them through § Update. With few landed changes a rate proves little: report the counts and say so.

## Replay

Run before an edit to a POLICY.md lands, and whenever a `classifier` miss is recorded. A ledger row is not such an edit. With neither, skip it and say so in the retro. It tests the classifier on history, with part of that history held out.

1. **Outcome set:** the causing PR of every row whose `miss` is `classifier`. Split it by row id: odd ids to tune on, even ids held out. With fewer than ten rows, use them all and report that nothing was held out.
2. **Clean sample:** the most recent landed `0_HUMAN` PRs with no outcome row, as many as the outcome set, at least ten. With fewer than ten in history, use them all and report the count.
3. For each PR, run [gate.md](gate.md) step 3 with the edited policy on that PR's diff, from its merge-base to its head, then compute its class with `gate.py decide`, using passing signals and no approvals.
4. **Recall:** the share of outcome-set PRs whose class is now 1 or higher. **Clean share:** the share of the clean sample still at class 0.
5. Edit the policy while reading only the tune half. Report recall on the held-out half.

Done when recall and clean share are in the policy PR's body beside their baselines. An edit that misses either one goes back to step 5.

## Update

Fix each miss at its source:

| Miss | Change |
| --- | --- |
| `classifier` | POLICY.md: describe the risk in § System, sharpen a classifier question, or add a floor kind. Describe the kind of change; add a path only under § Compliance paths |
| `review` | the repo's review guidance: name the defect class the reviewer should have reported |
| `tests` | a line in the repo's `CLAUDE.md` / `AGENTS.md` naming the proof that area needs, which every later order quotes, plus the regression test in the fix-forward |
| `standards` | one line in the repo's `CLAUDE.md` / `AGENTS.md` per finding pattern seen in two slices or two rounds; a missing ruling goes to the owner, and the order is re-issued quoting it. A repo with neither file gets an `AGENTS.md` |
| `design` | an issue to isolate the risky core; the floor stays until that lands |

Loosening needs evidence too: a floor or question that keeps asking for a human on changes with no outcomes is a cost. Propose the lower class with its replay numbers. Every update is a slice at the `policy` floor: it runs inner-loop steps 4–8 like any change, and the floor gives it the owner seat.

## Retro

Save one per batch as `RUN/retro.md` and post it to the tracker where there is one. Save the owner's rulings to the host's memory, where it has one:

```markdown
## Batch <id> retro: <date>
- Landed: <n> slices: <a> at 0_HUMAN, <b> at 1_HUMAN, <c> at 2_HUMAN; <r> reverted since. Blocked: <n>.
- Review rounds p95: <n> (target ≤ 2). Time to land, median: <h>.
- Outcomes: <n> new, <n> closed, <n> open. Tripwire as merged: <clear | set: reasons>.
- Baselines missed: <none | metric: value against target>.
- Slowed us: <one line>. Escaped us: <one line>.
- Changing: <policy line, standard, or design issue, each with its row id>.
```

The numbers are also how the owner comes to trust zero-human landing: show them every batch, including the batches where they got worse.

## Cadence

The outer loop runs at the end of every batch. A daily run is the owner's to schedule with their own scheduling command; a scheduled run executes this file with the last 24 hours as its window and posts the retro lines that changed.
