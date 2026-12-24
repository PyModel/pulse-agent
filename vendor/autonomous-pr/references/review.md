# Review: green has to mean something

The `review` signal is worth trusting only if a pass predicts a change with no incident-class defect, and a block costs one fix round. Both depend on the brief.

The target repo's own review rules come first. Where its `CLAUDE.md` / `AGENTS.md` names a review tool or limits how often it runs, use that tool at that cadence and map its result onto the `review` signal.

## Round 1: one full review at one SHA

Dispatch a fresh-context, read-only Claude agent. The brief, pasted inline:

- `BASE` and `HEAD` from [gate.md](gate.md) step 1; the base is the merge-base. The reviewer reads the commit as git objects (`git diff <base> <head>`, `git show <head>:<path>`, `git grep -n <pattern> <head> -- <paths>`).
- The ask, so the review can check the change against what was asked: the order's Ask and Slice sections, or for a PR built outside this pipeline its title and linked issue. A bare range has no ask: the review checks defects only and says so in `notes`.
- The repo's documented standards, by path.
- What to report: **must-fix** defects in lines this diff added or changed. A must-fix is a defect that would cause a wrong result, lost or exposed data, a broken contract, an outage, or a failure the tests cannot see. Wording, style and defects that were already there go under `notes` and block nothing.
- **One finding per pattern.** A mistake repeated in six places is one finding listing six instances.
- The report format below, returned in the final message.

Leave out the worker's report, the rest of the PR body and any earlier verdict. Draft PRs are skipped: review starts when the PR is marked ready.

## Report

```json
{
  "sha": "<40-hex head>",
  "by": "agent | inline",
  "verdict": "PASS | BLOCK",
  "findings": [
    {
      "id": "R1",
      "pattern": "<the mistake, stated once>",
      "instances": ["<file>:<line>", "<file>:<line>"],
      "why": "<what breaks, for whom>",
      "fix": "<the smallest change that removes the cause>"
    }
  ],
  "notes": ["<non-blocking observation>"]
}
```

`verdict` is `BLOCK` exactly when `findings` is non-empty. Save the report as `RUN/reviews/<slice>-r<round>.json`. The `review` signal is `pass` with `open_must_fix: 0` on a `PASS`, and `fail` with the count of findings on a `BLOCK`.

Before a finding goes to the worker, reproduce it against the code at that SHA. A finding you cannot reproduce goes back to the reviewer with the line that makes it unreachable; it stays out of the fix round.

## Round 2 and later: the delta only

Follow `blind-delta-review`. In short: a new fresh-context reviewer, the exact `<last reviewed sha>..<head>` range, a ledger of the earlier findings to mark `RESOLVED`, `PARTLY` or `NOT RESOLVED`, and new findings only in lines changed since the last reviewed SHA. A finding closed in an earlier round stays closed.

## Fix-round budget

Two fix rounds per slice. A slice that needs a third stops: record a `blocked_slice` outcome with the finding pattern that kept returning, then re-slice or ask the owner. Repeated rounds mean the order or the standards were unclear, and the outer loop fixes that at the source.

## The other half: standards

Fewer rounds come from both sides. When the same finding pattern appears in two slices, the outer loop turns it into one line in the repo's `CLAUDE.md` / `AGENTS.md`, so the next worker gets it right the first time.

## `second_review`

Required when a seat is short. Same brief and report as round 1, run on a different model family from the first reviewer, with no sight of the first review.
