# Review a specific revision

Apply the repository's required review tool, cadence and approval rules. Start the full review when the PR leaves draft. Give the reviewer the [merge base and head](gate.md), original request, scope and repository standards. Withhold the worker's report, prior verdicts and unrelated PR discussion.

## First review

Use an independent read-only session. Inspect Git objects at the specified revisions. Use `git diff "$BASE_SHA" "$HEAD_SHA"` for the change and `git show "$HEAD_SHA:$path"` for surrounding code. For a range with no request, limit the report to defects and disclose that scope.

Group repeated instances under one cause. Identify incorrect behavior, broken contracts, data loss, missing checks or other material failures. Give a reproduction or a concrete trace. Keep nonblocking feedback separate. Include pre-existing defects when they affect acceptance or verification.

Save a report for each revision. Replace the placeholders in this example with observations.

```json
{
  "sha": "<40-hex head>",
  "by": "agent",
  "verdict": "BLOCK",
  "findings": [
    {
      "id": "R1",
      "pattern": "<single cause>",
      "instances": ["<file>:<line>"],
      "why": "<observable failure and affected user>",
      "fix": "<correction and regression check>"
    }
  ],
  "notes": []
}
```

Use `"by": "inline"` if the operator performed an allowed inline review. Record that source in the signal as well. A completed review with open must-fix findings is `BLOCK`. Mark the signal `fail` and record the number of findings as `open_must_fix`. A completed `PASS` requires zero open findings. An unfinished review provides no pass.

## Fixes and follow-up

Validate findings against the stated revision. Return an unsupported claim for clarification. Supply the worker with the reproducible cause and required outcome.

For a delta review, start a fresh session with the previous reviewed SHA, new head and prior findings. Classify each earlier finding as resolved, partly resolved or unresolved. Identify any new issue in changed lines. Preserve closed findings unless there is evidence of a regression. Recheck the full scope if the change or project rules require it.

Use two fix rounds as the default batch budget. If another round is needed, record a `blocked_slice` [outcome](outer-loop.md). Reassess scope or seek a decision. If a pattern recurs across work items, improve the relevant standard and test.

## Independent second review

If the gate requires `second_review`, use a different model family or independent reviewer as policy directs. Give the same original brief without the first report. Record its own SHA, state and open finding count. An unavailable reviewer leaves this signal `not_run`.
