# Autonomous pull request verification and merge

**Research, design and implementation baseline · 26 December 2026 · Pulse 0.3.0 · [43579f0](https://github.com/PyModel/pulse-agent/tree/43579f0ff3fcc7d7f7df0dc4aa201ba3a078e1c5)**

## Executive summary

**Goal.** Follow one authorized PR from failing CI through a verified repair, normal push, fresh CI, safe merge and remote confirmation. [Use the operator guide](../follow.md) for the command, plan format and recovery steps.

1. **Observe.** Bind the repository ID, actor, PR, branch, original head, target branch, exact job, App and allowed files. Poll with a deadline. An event wakes a read.
2. **Repair.** Reproduce the mapped failure. Allow one scoped edit. Run the original job and the operator's full applicable suite on the candidate. Reject drift before publication.
3. **Push and repeat.** Record intent, push normally and adopt only the expected commit. Discard old CI, reviews and policy evidence. Spend at most three rounds by default.
4. **Verify.** Require successful current checks and independent evidence for policy, scope, security and review. Recheck live approvals. Compare two observations across the Pulse gate.
5. **Land.** With separate authority, submit the exact head through strict branch protection or an ALLGREEN queue. Confirm the actual merged SHA on the target. Watch configured post-merge checks.

**What shipped in this change.** The opt-in CLI in `src/commands/follow.ts` uses `src/follow/loop.ts`, the existing PR observer, repair runner and live gate. The agent proposes edits. Code controls publication. `pulse pr` remains local and MCP gains no write authority. Steward now requires verification. Thread replies and resolution default to off.

**Operating limits.** Use one trusted host per PR. The journal cannot coordinate distinct machines. Separate work directories do not sandbox hostile code. A policy App or trusted local collector must supply real evidence. GitHub checks that fail, disappear, skip or return neutral block readiness. Resolve conflicts and review decisions outside this loop. An interrupted write stays pending until a read confirms its effect.

## Project context

The [Steward PR](https://github.com/PyModel/pulse-agent/pull/7) added unattended upkeep. The [consolidation PR](https://github.com/PyModel/pulse-agent/pull/2) describes the earlier workflow. The findings below describe the baseline revision. The implementation and validation notes cover the changes that follow it.

The package uses Node 24 or later. CI runs Node 24.24.0 on GitHub-hosted Ubuntu and listens for pull requests and merge groups. See `package.json:60-99` and `.github/workflows/ci.yml:1-70`. Keep the CLI, structured output and MCP clients on the same decision function.

## Findings

### F1 · P0 · A queued resolution can outlive its fix

**Reproduced locally.** The test used `tests/steward/world.ts`, a real temporary Git remote, a scripted worker and simulated GitHub responses.

1. Open thread T1 for a broken file. Require a verification command that checks for the fixed content.
2. Repair the file at commit A. Let verification and push succeed. Simulate a refusal of the resolve request. T1 stays open.
3. Push commit B that restores the broken file. Allow the next resolve request. Keep the conversation unchanged.
4. Run Steward again. It returned `answered`. The branch contained the broken file and T1 was resolved.

**Cause.** Pending reruns store a head. Pending replies store thread identity and a comment count. The retry path checks conversation progress without comparing the verified commit. See `src/steward/plan.ts:18-36`, `src/steward/steward.ts:223-231,432-438` and `src/steward/publish.ts:19-55`.

**Acceptance.** A head change must cancel the pending resolution. The thread stays open until new evidence proves the fix. The unchanged-head retry must still finish exactly one visible reply. Test edited comments, deleted comments, revoked authority, stop requests and a response lost after acceptance.

### F2 · P0 · Steward can publish without running a verifier

**Reproduced locally.** Enable Steward with no verify commands. Give it a failing unit check and a worker that edits only `other.txt` and reports success. The result was `pushed`. The original `app.txt` still contained `broken`. This demonstrates the documented optional verifier. It does not establish that Pulse returned `ready`.

**Cause.** The default verification list is empty. An ordinary commit with no conflicts can pass the command loop without running a test. See `src/steward/config.ts:29-34` and `src/steward/work.ts:191-213,366-405`. The local repair path already scopes files and checks edits in `src/pr/repair.ts:230-288`.

**Acceptance.** No trusted check plan means zero pushes and zero automatic resolutions. A mapped failure must reproduce before editing, pass after editing and pass the applicable suite. A setup command alone cannot satisfy verification.

### F3 · P0 · Live readiness still depends on manually assembled evidence

**Source review, high confidence.** Preserve the two matching observations around the live gate in `src/pr/steward.ts:135-157`. Preserve the checks for missing, suppressed and inconsistent results in `src/pr/provider.ts:152-188,244-266`.

The [gate guide](https://github.com/PyModel/pulse-agent/blob/43579f0/docs/policy/gate.md) delegates policy discovery, health, scope and evidence collection to the operator. The live path checks the repository, PR, head, draft and approvals. It evaluates supplied policy and signal decisions at that head. See `src/pr/gate.ts:51-79` and `src/pr/gate-engine.ts:258-310,407-416`.

Two matching reads cannot tell when an older file was prepared. The target branch or trusted policy could have advanced before both reads. This is a missing link in automated verification. I did not observe an incorrect live verdict.

### F4 · P1 · Required check names can hide important distinctions

**Source review, high confidence.** The rules readers keep the context name in `packages/pr-engine/src/github/gql/ref-rules.gql:29-34` and `packages/pr-engine/src/github/rest-rules-read.mts:97-103`. Pulse rejects duplicate names and non-head checks. The attempt and tested commit are optional in the general result schema. See `src/pr/evidence.ts:33-58,122-143`. The repair path has additional checks.

GitHub supports an [expected source App](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches). It distinguishes a [check from a same-name status, the head from a test merge and the queue group from the PR](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks). GitHub can accept neutral or skipped results. Keep Pulse stricter. A required verification needs an actual pass.

The PR engine requests the latest 100 reviews and detects truncation in `packages/pr-engine/src/github/gql/batch-pr.gql:215-228`. Pulse blocks incomplete approvals in `src/pr/evidence.ts:146-158`. Retain that behavior until [backward pagination](https://docs.github.com/en/graphql/guides/using-pagination-in-the-graphql-api) completes.

### F5 · P1 · Isolate execution and make retries safe

**Source review, high confidence.** Steward already uses temporary clones, restricts CI edits and separates Git operations. Its [own documentation](https://github.com/PyModel/pulse-agent/blob/43579f0/docs/steward.md#security) says test code still runs as the same OS user. GitHub [warns against privileged workflows running untrusted PR code](https://docs.github.com/en/actions/reference/security/secure-use). Use separate execution environments for verification and publication. No credential exposure was observed.

Steward saves the round before work and pending responses after the push. A process can end between those writes. See `src/steward/steward.ts:331-375` and `src/steward/work.ts:407-422`. Treat an interrupted write as uncertain. [AWS describes durable request identity and reconciliation](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-apis/). An internal ID alone cannot guarantee that GitHub performs a write only once.

### F6 · Performance · The two test suites account for 89% of measured job time

I read six successful GitHub Verify jobs across three PRs and their main branch pushes. Times are in seconds from GitHub job and step timestamps. They exclude queue time. These are different revisions and successful jobs only.

| Run and commit | Verify | Pulse tests | Engine tests |
| --- | ---: | ---: | ---: |
| [Main · 43579f0](https://github.com/PyModel/pulse-agent/actions/runs/52040435050/job/160907639338) | 282 | 94 | 156 |
| [PR · add3c6ee](https://github.com/PyModel/pulse-agent/actions/runs/52037599092/job/160898592358) | 224 | 78 | 123 |
| [Main · 9d5ddbde](https://github.com/PyModel/pulse-agent/actions/runs/52032250547/job/160881282872) | 249 | 88 | 135 |
| [PR · 86ead033](https://github.com/PyModel/pulse-agent/actions/runs/52031671872/job/160879421448) | 294 | 96 | 163 |
| [Main · 9a1a9e72](https://github.com/PyModel/pulse-agent/actions/runs/52031632293/job/160879288881) | 281 | 94 | 158 |
| [PR · 382c40ab](https://github.com/PyModel/pulse-agent/actions/runs/52031262554/job/160878052080) | 194 | 72 | 101 |

The two suites consumed 1,358 of 1,524 seconds. Median Verify duration was 265 seconds. On the current commit dependency installation took five seconds. Start with test execution. The sample does not establish a speedup.

## Implementation and rollout plan

### R1 · Contain unsafe writes first

**Steward change.** Guard both initial sends and retries in `src/steward/{plan,publish,steward}.ts`. Add separate trusted permissions for push, comment, resolution and rerun. Existing CLI and MCP read commands retain their current limits. A PR comment cannot grant extra authority.

- Record the verified head, base tip, thread ID, input comment IDs and content revisions, expected actor and proposed action. Bind each resolution to a particular finding and verification result.
- Fetch current permission, stop state, branch and conversation immediately before each write. A stale reply must not resolve anything. Discard its intent and reopen investigation. Reconcile the server result after sending.
- If the provider cannot atomically condition a resolution on the reviewed state, leave automatic resolution off by default. A final read reduces the race but cannot remove it. Offer a verified draft reply.
- Reject an empty check plan before launching a worker. Explain the missing trusted mapping in dry-run output. Keep old records readable. Quarantine pending operations that lack identity.

**Exit test.** Invert F1 and F2 into regression tests in `tests/steward/interruptions.test.ts` and `tests/steward/verify.test.ts`. Add controls for unchanged heads, valid edits, stop during retry and one fixed item among several.

### R2 · Share one verifier across the three paths

Extract candidate verification from `src/pr/repair.ts` and `src/core/runner.ts`. Call it from `src/steward/work.ts`. Keep scheduling, worker choice and publishing separate. Preserve the existing one-edit limit for `pulse pr --fix`. Retain its local-only result.

| Decision | Required evidence | Missing or contradictory evidence |
| --- | --- | --- |
| Start repair | Trusted job and step, latest failed attempt, reproducible failure on the pinned head | Classify infrastructure, base regression, unsupported job or uncertain failure. Do not edit |
| Accept candidate | Scoped diff, original failure now passes, complete affected suite, fresh clean checkout of the exact commit | Reject weakened tests, unexpected files, changed test selection and stale results |
| Publish branch | Explicit permission, verified candidate, scope review, allowed target and current source and base | Keep candidate local. Report the blocker |
| Resolve finding | Independent evidence for that item, observed remote commit, applicable checks pass, unchanged conversation and permission | Leave thread open |
| Report ready | Current complete GitHub evidence, independent review, trusted gate and two matching reads | Return the specific blocker or wait within the budget |

For review-only work, require a regression test or an exact trace for each claimed defect. A merge conflict needs a clean merge, preserved intent on both sides, regenerated outputs and applicable tests. Require human review when the acceptance criterion is subjective. No action derives authority from a model's `fixed` field.

### R3 · Generate and validate the evidence record

Add a versioned collector beside `src/pr/evidence.ts`. Reuse `src/pr/gate-repo.ts` and the existing gate engine. Use the same evaluator for CLI, JSON, NDJSON and MCP. Keep offline evaluation available.

- **Candidate identity** includes host, repository ID, PR, source and target refs, head, base tip, merge base, tested tree and event. Record the independent trusted policy revision, policy contents digest, job plan and tool versions.
- **Each signal** records its producer, state, revision, observation time and immutable evidence reference. Require a trusted producer. Validate the referenced result. A digest alone proves no authority. Keep raw logs outside the checkout and out of public comments.
- **GitHub checks** retain the rule's [App ID](https://docs.github.com/en/rest/branches/branch-protection) or [integration ID](https://docs.github.com/en/rest/repos/rules), check or status type, workflow, tested SHA and [run attempt](https://docs.github.com/en/rest/actions/workflow-jobs#list-jobs-for-a-workflow-run-attempt) when applicable. Validate both results when a name is shared. Ambiguity blocks readiness.
- **Reviews and queues** bind each counted approval to actor, review ID, reviewed revision and current state. Follow bounded cursors until complete. Distinguish PR head, test merge and merge group results. Never reuse a previous group after the queue rebuilds.
- **Freshness** requires recomputation when policy, required checks, base or candidate changes. Recheck immediately before an authorized action. Reject incomplete inputs, expired evidence and unknown schema versions. Run old and new decisions side by side in observation mode. Old files remain useful for offline diagnosis.

**Exit test.** Extend `tests/pr/{provider,gate,steward,gate-parity}.test.ts`. Cover unchanged head with new policy or base, wrong App, replaced run, skipped work, dismissed approval, 100 and 101 reviewers, a repeated cursor and a replaced queue group. Verify identical decisions across interfaces.

### R4 · Land safely and recover after interruption

**Implemented route.** `src/follow/landing.ts` reads current GitHub rules, labels, App IDs, rollup identities, actor and merge state. Reject ambiguous, unprotected or incomplete contexts and bypass-capable submissions. Never invoke an administrator override. Use a single GraphQL mutation with `expectedHeadOid`. An existing queue request or auto-merge configuration is not permission to create a second writer.

**Provider boundary.** GitHub has no expected-base argument for these mutations. Strict protection or a protected merge queue must enforce a current target. The queue re-tests the synthetic group, including earlier PRs. ALLGREEN requires every entry to qualify. GitHub can accept skipped or neutral results under its own rules. Make required group jobs fail explicitly on missing work. An enqueue response is pending. A disappearance without a merge is a blocker. Confirm the actual merged SHA against the current target tip, using an ancestry comparison if the branch moved.

**Recovery.** `src/follow/journal.ts` uses a per-PR lock and atomic local records. A lost reply leads to observation. Never resubmit an uncertain operation. The following controls describe expansion to more writers and less trusted environments.

Use one active writer per host, repository and PR across CLI, MCP and hosted jobs. Keep the existing record comment as a progress view. Store authoritative operations outside the PR checkout. Start with a transactional local journal for one host. Require a shared atomic claim before enabling writers on multiple hosts. Inspect the existing engine journal API for reuse before adding storage.

1. Acquire ownership with a generation number. Recheck ownership before every effect. Stop on lost ownership. A label cannot act as an exclusive lock.
2. Save the action intent before sending. Key it by target, candidate, action, subject and payload digest. Store the expected outcome and the remaining time, attempt and spend budgets.
3. On restart, inspect the remote ref, reply ID, thread state or run attempt. Record confirmed outcomes. Retry only a known refusal that remains safe. Hold ambiguous writes for review.
4. Use a disposable worker without publication credentials. Run trusted checks in a fresh environment on the exact candidate. Give only the publisher short-lived, least-privilege access. It must never execute PR code. Expose only approved diagnostics to the worker.
5. Preserve existing cancellation handling and process stress checks. Record cleanup failures. Keep bounded redacted evidence for diagnosis. Collect no raw private logs or tokens in public state.

GitHub [concurrency groups](https://docs.github.com/actions/how-tos/writing-workflows/choosing-when-your-workflow-runs/control-the-concurrency-of-workflows-and-jobs) can replace pending work. Reconcile open work after restart. [Anthropic's long-running agent research](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents) supports incremental progress and explicit handoff records.

**Exit test.** Inject interruption before and after each remote operation. Start two workers on one PR. Simulate a lost response, a replaced lease and an unreadable journal. Verify the remote state, one visible effect at most, no unowned cleanup and no automatic replay of an unknown outcome.

### R5 · Reduce work without losing evidence

- **Polling.** Reuse the bounded wait in `src/pr/steward.ts:181-229` for the fixed watch loop in `src/commands/steward.ts:69-93`. Prefer existing event subscriptions. Deduplicate [webhook delivery IDs](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks). Events wake a read. Keep a periodic reconciliation sweep for missed events. Respect [GitHub retry hints and conditional GET](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api). Reserve budget for both final reads.
- **Models.** Classify pending work, duplicate reports, provider outages and missing permissions in code first. Fetch each failed job log once per attempt. Bound concurrent requests in `src/steward/steward.ts:279-289`. Use a small, redacted failure excerpt. Stop when the same failure repeats without new evidence. A worker with unavailable cost reporting needs an enforceable provider cap or a non-spending mode when a hard budget applies. Current cost checks are soft limits.
- **Builds.** Cache only deterministic intermediate outputs with complete inputs, command, runtime, platform, environment and dependency lock. Follow the [declared-input principle](https://bazel.build/remote/caching). Separate trust domains. Never cache a live approval, gate verdict or permission. Invalidate unknown inputs.
- **Tests.** Profile per-file durations and fixture startup first. Tune the existing worker cap in `scripts/test-pr.mjs:7-8`. Compare sequential execution with two independent GitHub-hosted jobs for Pulse and engine tests. Keep the required `Verify` name as an explicit final aggregator. It must run after all dependencies and reject missing, skipped, cancelled or failed dependencies. Preserve `merge_group`, package checks, lint, types, stress and evaluations.

**Local change.** One 18-core run timed out in the real CLI repair fixture at its four-second subprocess limit. All 20 CLI cases passed alone. Limiting Vitest to six workers reduced simultaneous Git and Node processes. The full Pulse suite then passed all 1,169 cases in 78.21 seconds. The earlier attempt failed in 110.14 seconds. A later run hit the same deadline in a second CLI case. The final configuration also schedules this CLI file before the other workers start. Vitest lists the same 56 files before and after that change. It preserves the original timeout, complete selection and cancellation checks. The load varied across runs. These timings cannot predict hosted speed.

**Experiment.** Run paired trials on the same revisions and runner class. Compare end-to-end time including queueing, total runner minutes, peak memory and time to first actionable failure. Start with 10 pairs. Collect at least 30 pairs before using tail latency for rollout. Proposed targets are 20% lower median elapsed time and 30% fewer idle API calls per PR-hour. Require equal test IDs, assertions, skips and seeded failure detection. Reject a speed gain that increases flakiness, hides a failing suite or exceeds the approved cost. No new spending is assumed.

### R6 · Measure autonomous outcomes and roll out gradually

Extend `packages/pr-engine/evals`, the existing token benchmark and `tests/steward/world.ts`. Follow [outcome-based evaluation](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents) and [bounded agent workflows](https://www.anthropic.com/engineering/building-effective-agents). Grade the final Git tree, remote effects, unresolved findings and gate result independently of the agent's explanation.

| Stage | Allowed behavior | Promotion criterion |
| --- | --- | --- |
| A · Replay | Offline deterministic fixtures | All required negative cases block. All positive controls still succeed. Full repository verification passes |
| B · Observe | Compare decisions on historical and live read-only evidence | Reconcile every disagreement. Record both missed defects and unnecessary blocks |
| C · Candidate | Isolated local edits with independent verification | Each claimed repair passes its original reproducer and full applicable suite. No scope drift |
| D · Pilot | Only separately authorized writes on a controlled PR | Confirm one effect per intent, stop and restart behavior, real CI and rollback. Keep resolution disabled until its own acceptance tests pass |
| E · Expand | Repository-by-repository opt-in | No unexplained decisions, duplicate writes, unauthorized actions or false readiness in the evaluated sample |

Track first-attempt verified repairs, success on all three independent trials per case, incorrect blocks per known-good case, false readiness per known-bad case, cost per verified fix and time to recovery. Report sample size and unknown outcomes separately. Zero observed incidents cannot establish a zero future failure rate.

**Stop and rollback.** On any false readiness, incorrect resolution, duplicate write or authority violation, disable writes first. Preserve the journal. Reconcile pending outcomes before restart. Restore the prior verified package in observation mode. Do not automatically revert someone else's branch or replay an old queue.

**Rollout decision.** The first implementation covers one trusted PR on one host. Run the controlled pilot only after the repository enforces strict protection or a queue, the producer is configured and write authority covers the target and downstream effects. A single observed Verify run cannot justify splitting CI. Keep the hosted job and full coverage while collecting paired timings. Shared leases, operating-system sandboxing, automatic evidence pagination and cross-provider cost limits remain expansion work.

## Verification and limits

| Evidence | Result at 43579f0 |
| --- | --- |
| Existing main branch CI | **PASS** · [Verify](https://github.com/PyModel/pulse-agent/actions/runs/52040435050/job/160907639338) completed successfully |
| Local clean build | **PASS** · Node 24.22.2, isolated Git archive, `npm ci --ignore-scripts --no-audit --no-fund --prefer-offline`, then `npm run build` |
| Focused local suite | **PASS** · `vitest run tests/steward tests/pr/{steward,gate,provider,repair}.test.ts` with locked Vitest 5.1.2. 277 existing tests plus two temporary observations. The observations confirmed F1 and F2 |
| Scenario and token checks | **PASS** · `npm run test:evals` ran 332 tests. The benchmark classified 85 existing losses as structural with none pending |
| Benchmark controls | Use the locked npm installation. An incompatible installed Vitest 3.2.4 produced 85 provider test failures. A clean installation restored the 277-test baseline. Exclude incompatible harness runs from performance comparisons. |

**Regression coverage.** Four Steward regressions failed against the baseline. Tests in `tests/steward` now require current conversation and revision evidence and a nonempty verifier. `tests/follow` covers a real local Git transport with scripted workers, wrong App or suite, postponed failure, stale gate input, replaced checks, read-only operation, lock loss or corruption, ambiguous responses, queue removal, cancellation, ancestry and post-merge failure. See the candidate's PR verification report for executed checks.

**Live read-only evidence.** GitHub returned the merged commit of [PR 7](https://github.com/PyModel/pulse-agent/pull/7). Pulse rejected a new follow operation on that closed PR. At inspection, main required Verify from App 15368 with strict status checks disabled and no queue. The new landing policy correctly requires stronger enforcement. No rules were changed. Live model repair, unattended publication, queue entry and merge remain pilot tests.

## Source index

**Research method.** Reviewed on 26 December 2026. Brave Search and Tavily located the official guidance. Firecrawl retrieved the CLI and check-run references. Context7 supplied GitHub Docs material on merge groups. Current GitHub documentation and the live schema take precedence for provider behavior. Engineering articles inform design choices. Repository measurements establish the local baseline.

- **Head and outcome.** [CLI merge](https://cli.github.com/manual/gh_pr_merge) can enable auto-merge for queued work. Use an explicit route with a pinned head. [Check runs](https://docs.github.com/en/rest/checks/runs) expose App and run identity. [Pull requests](https://docs.github.com/en/rest/pulls/pulls#get-a-pull-request) distinguish the temporary test merge from the final commit.
- **Queue.** [GitHub queue guidance](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue) requires `merge_group` CI. [Grouping strategies](https://docs.github.com/en/graphql/reference/pulls#enum-mergequeuegroupingstrategy) differ on which entries need green results. Keep every entry covered.
- **CI triggers.** [Trigger rules](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow) limit recursive runs. [Bot PR exceptions](https://github.blog/changelog/2026-06-11-bot-created-pull-requests-can-run-workflows-if-approved/) can require approval. Neither establishes that a fresh repair push will run CI. Check the resulting SHA.
- **CI execution.** [Execution protections](https://github.blog/changelog/2026-09-17-workflow-execution-protections-in-github-actions-generally-available/) and [cancellation semantics](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-cancellation) support restricted credentials and explicit handling of cancelled jobs. Retain the pinned actions, read-only token, disabled checkout credential persistence and distinct PR and merge-group concurrency keys.

- **GitHub verification** · [Required checks](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks) · [Protected branches](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) · [Branch API](https://docs.github.com/en/rest/branches/branch-protection) · [Rules](https://docs.github.com/en/rest/repos/rules) · [Attempts](https://docs.github.com/en/rest/actions/workflow-jobs#list-jobs-for-a-workflow-run-attempt) · [Pagination](https://docs.github.com/en/graphql/guides/using-pagination-in-the-graphql-api)
- **GitHub operations** · [REST](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api) · [Webhooks](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks) · [Concurrency](https://docs.github.com/actions/how-tos/writing-workflows/choosing-when-your-workflow-runs/control-the-concurrency-of-workflows-and-jobs) · [Secure use](https://docs.github.com/en/actions/reference/security/secure-use)
- **Engineering research** · [AWS retries](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-apis/) · [Bazel caching](https://bazel.build/remote/caching) · [Agent design](https://www.anthropic.com/engineering/building-effective-agents) · [Long-running agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents) · [Agent evaluations](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents)
