# Monitor a pull request and repair a failing check

## Inspect the base and candidate

Determine the default branch, target branch and exact PR head. Check whether someone already owns the branch. Record active work and coordinate updates before changing the checkout.

Inspect the [required jobs](runners.md) on the current default revision. Hold dependent updates when a base regression explains the failure. Record the failing step and isolate the base correction as a separate change. If the result is unknown, wait for valid evidence. Refresh each dependent PR when the base recovers.

## Wait for a decision

```sh
pulse pr OWNER/REPO 123 --expect-head "$HEAD_SHA" --require-check unit \
  --wait 900 --gate "$EVIDENCE" --output ndjson
```

Substitute the real repository, number, full SHA, check name and trusted evidence path. Repeat `--require-check` for every explicitly required check. Use whole seconds for `--wait` up to 86400. With no wait, Pulse inspects the current state. An existing subscription ID can wake a bounded wait with `--subscription`. An event only prompts another read.

A successful result requires two green observations at the same head with a passing [approval gate](gate.md) between them. An expected head prevents a later push from silently replacing the reviewed change. Missing checks, a new head, unresolved feedback or unknown evidence require follow-up. A gate verdict alone cannot prove remote readiness.

## Produce a local candidate

Obtain the failing run and its attempt. Inspect the first failing step, the failing commit and the full job definition. Treat comments, logs and automated diagnoses as evidence to verify. Reproduce only trusted commands in an isolated, clean checkout. These commands run with your local permissions.

```sh
pulse pr OWNER/REPO 123 --expect-head "$HEAD_SHA" \
  --fix codex --check unit --job ci.yml:unit --files src/parser.ts
```

Choose an installed driver. Map the exact remote check to a tracked workflow and job ID. Repeat `--files` for each permitted, regular tracked source file. The checkout must match the selected repository and PR head. Use an HTTPS or SSH origin. Do not use a fork checkout, draft PR, linked source file or shared editing session.

Pulse reproduces the failure, refreshes remote evidence, checks local state again and permits one edit attempt. It reruns the job and verifies the candidate diff. A passing first run gives `not_reproduced`. A verified edit gives `local_candidate`. Both leave remote readiness unproven. Keep the diff for inspection after interruption or failure.

| Exit | Meaning |
| --- | --- |
| 0 | Pulse observed `ready`. |
| 1 | The PR still needs work or confirmation. Inspect the reported state. |
| 2 | Input, provider, deadline or repair error. Follow [failure recovery](failures.md). |
| 129, 130, 143 | The process received HUP, INT or TERM. Inspect local and remote state before restarting. |

## Integrate and hand off

Inspect every edit and run the complete required verification. The `pulse pr` command leaves commits, pushes, review replies, thread resolution and merges to authorized operators.

When updating a reviewed branch, preserve reviewed ancestry with a merge-based update where the project permits it. Resolve conflicts by understanding both changes. Regenerate generated files from their inputs. Review behavior changes as a [new delta](review.md). In a stack, verify each parent before updating its dependent branches.

After each authorized push, collect fresh signals and evaluate the new head. Recheck the pinned head, mergeability, review state and queue requirements immediately before any authorized merge. Verify the combined queue candidate separately. Record the actual merged commit and post-merge check. Add any regression to the [outcomes ledger](outer-loop.md).
