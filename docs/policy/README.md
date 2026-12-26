# Pull request policy in Pulse Agent

Pulse evaluates an evidence file against one commit. The operator collects evidence, handles review findings and checks delivery authority. A verdict describes the evidence. It cannot authorize a write, merge, deployment or release.

## Choose a task

| Goal | Procedure | Pulse command |
| --- | --- | --- |
| Prepare a repository | [Write the policy and inspect setup](policy.md) | `pulse gate setup --repo . --ref origin/main` |
| Assess a PR or commit range | [Build and evaluate evidence](gate.md) | `pulse gate decide evidence.json` |
| Find the applicable policy | [Resolve nested rules](policy.md) | `pulse gate policy-chain --root . --ref origin/main -- src/file.ts` |
| Monitor a reviewed PR | [Check the head and handle failures](steward.md) | `pulse pr OWNER/REPO 123 --expect-head "$HEAD_SHA" --wait 900 --gate "$EVIDENCE"` |
| Inspect past outcomes | [Measure and adjust policy](outer-loop.md) | `pulse gate health --ref origin/main --outcomes policy/outcomes.jsonl` |

These examples assume the default branch is `main`. Choose the actual default branch. For an offline repository, use its local default ref and leave GitHub checks unverified.

The matching MCP tools are `pulse_gate_setup`, `pulse_gate_decide`, `pulse_gate_policy_chain`, `pulse_pr_status` and `pulse_gate_health`. Use the [example evidence](../../examples/gate-input.example.json) for an offline smoke test. Replace every sample observation before assessing a change.

## Assign responsibility

- The operator maps the request to independently reviewable changes, coordinates checks and records decisions.
- Each worker owns one change in an isolated worktree. Use a [worker order](worker-order.md) to specify its scope and evidence.
- A classifier reads the policy and diff. A separate [reviewer](review.md) checks the change. Neither edits the branch.
- The operator or a designated maintainer handles conflicts and failing checks. Coordinate with anyone already working on the branch.
- Only the people named in the approved policy can fill human approval seats. Follow all additional repository rules.

Use fresh, read-only sessions for classification and review where available. If the policy allows the operator to do both reads, classify first. Mark each inline answer and review with `"source": "inline"`. Disclose `inline_reads` with the verdict. If the policy requires independent review, keep that signal incomplete until an independent reviewer finishes.

## Run a batch

1. **Check setup.** Run `pulse doctor --output json`, `pulse gate setup` and `pulse gate health` against the correct repository. Check the default branch SHA, its CI results and [runner capacity](runners.md). Record every missing requirement. A gap in setup needs a policy decision. Never invent a passing signal.
2. **Define scope.** Preserve the request and identify its expected behavior. Map each requirement to a work item, or record why it is outside scope. Assign overlapping files to one owner. Sequence dependent items.
3. **Build.** Give each worker its starting SHA and acceptance criteria. Reproduce the failure, apply the correction and run the relevant checks. Verify the final diff against the allowed files.
4. **Collect evidence.** Record tests, review, security and scope for the same SHA. Run any extra checks the applicable policy requires. Keep a draft out of the approval workflow.
5. **Evaluate.** Save the [gate report](gate.md) with the input and review. Reproduce each blocking finding. Return it to the worker and review the resulting delta. Collect any missing human decisions together.
6. **Monitor.** Use [PR monitoring](steward.md) to check remote state, diagnose failures and produce a local repair candidate where authorized. Every new commit needs new evidence.
7. **Hand off.** Record the exact candidate, remaining blockers and any required owner decision. Confirm authorization and all repository requirements before a separate landing operation. Verify the actual merge and post-merge checks before recording delivery.
8. **Review outcomes.** Record incidents and blocked work. [Compare results to the policy baselines](outer-loop.md) and propose changes with supporting evidence.

## Resume safely

Keep one private record per batch outside the PR checkout. A useful layout includes `ledger.md`, `orders/`, `reviews/`, `gate/` and `retro.md`. Pulse does not create these records automatically. Use the existing tracker if it serves the same purpose.

Include each work item's issue, branch, PR, head, step, intent, result, verdict, fix rounds and opening and landing times. Record intent before a state change and the observed result afterwards. On restart, review unresolved intents using [failure recovery](failures.md) before issuing another write. Keep credentials, raw logs and personal information out of records.
