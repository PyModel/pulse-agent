# Read CI evidence and manage runner capacity

Keep public repositories on GitHub-hosted runners. Use a private runner pool only where explicitly configured and authorized. Read actual run metadata to identify the runner, event, commit, attempt and check publisher. A workflow label alone does not prove where a job ran.

## Interpret each required job

| Observed result | Evidence state |
| --- | --- |
| The expected job completed successfully on the intended candidate | `pass` |
| A required step failed | `fail` |
| Queued or running | `pending` |
| Missing job, skipped check, neutral conclusion, approval required or unavailable runner | `not_run` |
| Cancelled, interrupted or superseded attempt | Record the failed attempt and missing current evidence. Never count it as a pass. |
| Timed out | Record a failure and identify the interrupted step. |

Record the reason for incomplete evidence in `source`. Do not pass the aggregate test signal until every required result is present and successful. An empty check list proves nothing. A cancelled or incomplete run cannot justify changing source code without a reproduced failure.

For GitHub Actions, inspect runs for the selected commit and the actual jobs in each relevant attempt.

```sh
gh run list --repo "$REPO" --commit "$HEAD_SHA" --json databaseId,workflowName,status,conclusion
gh run view "$RUN_ID" --repo "$REPO" --attempt "$ATTEMPT" --json event,headSha,attempt,jobs
```

Check the entire required set, including results outside Actions. Verify a PR head, its test merge and the combined merge-queue SHA separately. Keep cancelled and superseded attempts in the history. A later push invalidates earlier evidence for the new head.

## Manage contention

Use the policy's concurrency limit. Include queued jobs when deciding whether to start more work. Coordinate one authorized push per change round to avoid duplicate runs. Let the workflow handle superseded PR runs. Never cancel a different branch's checks to free capacity.

If no queued job starts for about 15 minutes, document the queue, elapsed time and runner availability. Tell the operator once. Continue independent local work. Keep dependent landings on hold while the base result is unavailable.

A policy may identify a trusted offline command for a clean export of the exact SHA. Label that evidence `"source": "local fallback"`. It cannot replace required GitHub checks. In a repository with no remote, identify the actual local verification command and its limits.

## Changes to CI infrastructure

Review modified workflows, runner labels, setup scripts and changes to credentials, network access or mounts before publishing. A push can run the proposed workflow immediately. Confirm who owns that operation and what it can trigger. Preserve required checks and isolate private jobs. Do not run untrusted PR commands with privileged access.

Return to [PR monitoring](steward.md) once the relevant revision has complete evidence.
