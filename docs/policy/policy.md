# Define repository policy

Describe concrete failure consequences in the root `POLICY.md`. State who uses the product, what users can lose, and where recovery requires a migration, release or manual action. Use these facts when classifying a change.

## Resolve applicable files

```sh
pulse gate policy-chain --root . --ref origin/main -- src/file.ts docs/guide.md
git ls-files -z | pulse gate policy-chain --root . -z
```

The first command reads the approved revision. The second previews policy in the working tree. Check the producer's exit status as well as Pulse's. Use [the merge-base pipeline](gate.md) for a PR.

With no positional paths, pipe a UTF-8 path list with one path per line. Use `-z` for Git's NUL-delimited output to preserve spaces, embedded newlines and Unicode. Keep input within 4 MiB. For larger lists, process complete path batches and combine the results. Empty input, paths outside the repository and quoted Git output are errors.

The result lists each path's applicable files, nearest first, in `paths`. It also reports the combined `policy_files` and `uncovered` paths. The operator applies the following rules.

1. Read the nearest system description together with the root description.
2. For classifiers, signals and worker roles, use the nearest policy defining the section for that path. Answer different versions of a question separately. Any positive answer applies to the change.
3. A nested policy can add a floor or raise its class. Lower a class only where ancestors allow it. Keep every locked floor and all seven built-in kinds.
4. Take the highest class across all affected paths. Never use class zero for a floor.
5. Read human approvers, incident exceptions, runners, landing, baselines and outcomes only from the root.

## Root template

Replace the placeholders with reviewed values. Keep section names, signal table headings and the owner and ledger list entries intact. The setup check reads those fields.

```markdown
# POLICY

## System
<Describe the product, user impact, invariants and recovery constraints.>

## Humans
- owner: <handle>
- second: <optional second handle>

## Floors
| Kind | Class | Locked | Applies when the change affects |
| --- | --- | --- | --- |
| billing | 2 | | Charges, refunds, billing calculations or payment providers |
| user_data | 2 | | Storage, export, sharing, deletion or logging of personal data |
| auth | 2 | | Login, sessions, tokens, roles or permission checks |
| credentials | 2 | | Creation, storage, retrieval or rotation of credentials |
| security | 2 | | Security controls, sandboxing or validation at a trust boundary |
| compliance | 2 | yes | A listed compliance path |
| policy | 1 | yes | Policy, outcomes, workflows, required checks, runner configuration, branch protections or agent instructions |

## Compliance paths
- <path pattern and obligation, or none>

## Classifiers
- risk: Could a failure cause harm that a revert would leave unresolved?
- architecture: Does this break a system invariant or cross a documented boundary?
- decisions: Does this settle an open product or UX question?

## Break glass
- waivable: none

## Signals
| Name | Source |
| --- | --- |
| tests | <required suite and command> |
| review | Independent review at the current SHA |
| security | <required scanner or security review> |
| scope | Compare the full diff with the agreed scope |
| second_review | Independent second reviewer when a human seat is unavailable |

## Lanes
- worker: <approved worker and concurrency limit>
- reviewer: <independent read-only reviewer>

## Runners
- pool: GitHub-hosted
- slots: <available concurrent jobs>
- when the pool is down: hold

## Landing
- branch: <target branch>
- merge: <approved method or queue>
- check: <post-merge verification command>

## Baselines
| Metric | Target | Window |
| --- | --- | --- |
| Open outcomes from 0_HUMAN landings | 0 | All history |
| Reverts without an outcome row | 0 | All history |
| Reverts per 1,000 landed changes | At most <N> | 30 days with at least <M> changes |
| Review rounds at the 95th percentile | At most 2 | 30 days |
| Classifier recall | At least <X>% | Each policy edit |
| Clean sample at 0_HUMAN | At least <Y>% | Each policy edit |

## Outcomes
- ledger: policy/outcomes.jsonl
```

Each classifier question asks for one human on a positive answer by default. Mark any question requiring two humans explicitly. Omit the second handle if there is only one approver. The [gate](gate.md) adds an independent signal when an approval seat is unavailable.

## Set up and maintain the policy

1. Inspect repository instructions, entry points, data stores, payment and access paths, workflows, deployment configuration and recent history. Identify who can approve changes and which checks provide evidence. Record unresolved choices.
2. Check the actual [runner pool](runners.md) and branch rules. Identify mandatory workflow checks such as `actionlint` and `zizmor` when configured. Record any missing security check as `not_run`. Keep existing required checks and review rules.
3. Create the [outcomes ledger](outer-loop.md) and reconcile recent reverts. Start with 90 days of history when available. Keep policy and ledger changes on a review branch.
4. Run `pulse gate setup --repo . --ref HEAD --since "90 days ago"` after committing the proposed policy. Inspect `checks`, `missing` and `ready`. Exit 1 means setup is incomplete. Exit 2 indicates an input or operational error.
5. Compare the proposed setup with the default branch. Check all tracked paths for missing policy. Record any open decisions and seek owner approval for the policy change. Repeat setup at the accepted default revision.

The setup check inspects the root policy, owner, test and security sources, ledger and recent revert coverage. It does not validate every policy choice or prove that any check ran.

Review the policy in force when the change started. A PR cannot lower its own requirements by editing a local copy. Before relaxing a floor, run [historical replay](outer-loop.md). If unrelated changes repeatedly affect a critical component, first consider isolating that component.
