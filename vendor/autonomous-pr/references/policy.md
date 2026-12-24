# POLICY.md: what a repo tells the gate

A policy file describes the system in plain words, so a classifier can judge a change against it. The description does the work: describe the product, where the risks are and where fixing is expensive, then ask whether this change needs a human. That simple form beat a tree of risky-file lists, sizes and scores, which flagged too many safe changes. So floors here are **kinds of change**, answered by reading the diff. Paths appear in one place only: § Compliance paths.

## Where policy lives

- **Root `POLICY.md`:** the default for the whole repo, with every section below.
- **Nested `POLICY.md`** in any directory: overrides for that subtree (another product surface, a database, a billing service). It carries only the sections it changes.
- `git -c core.quotepath=off diff --no-renames --name-only -z <base> <head> | python3 <skill-dir>/scripts/gate.py policy-chain -z --root <repo> --ref origin/<default>` prints, for each changed path, the files that apply, nearest first, and the paths no file covers. `--ref` reads the policy from the default branch whatever branch is checked out.

## How files combine

1. For each changed path, read its chain nearest first.
2. **System:** the nearest file's text is read together with the root's.
3. **Classifiers, Signals, Lanes:** the nearest file that has the section decides for its paths. A classifier is answered once per file, and is yes for the diff when it is yes for any path.
4. **Floors:** a nested file may add a kind, raise a class, or lower a class that is not locked. A locked row in any file above applies as written.
5. The seven built-in kinds (`billing`, `user_data`, `auth`, `credentials`, `security`, `compliance`, `policy`) stay in every answer set at class 1 or 2; the gate refuses an input that omits one. A nested file for a demo or test subtree may move `billing` from 2 to 1. Class 0 is not a floor.
6. The diff's class is the highest class any changed path reaches.
7. **Humans, Break glass, Runners, Landing, Baselines, Outcomes** are root-only.

## Template

Copy, then replace every `<…>`. Delete a repo-specific row the product has no use for; keep the seven built-in kinds.

```markdown
# POLICY

## System
<What this product is and who depends on it.>
<Where a wrong change does harm: money, user data, access, anything a user cannot undo.>
<Where recovery is slow or costly: code that runs before the app can update itself, migrations, on-disk formats, clients already shipped.>

## Humans
- owner: <handle>      <!-- the person who asks for changes; the gate matches this exact handle -->
- second: <handle>     <!-- delete this line when there is no second person -->

## Floors
| Kind | Class | Locked | The diff hits it when |
| --- | --- | --- | --- |
| billing | 2 | | it changes what is charged, refunded, metered or invoiced, or code that talks to the payment provider |
| user_data | 2 | | it changes how personal or customer data is stored, exported, deleted, shared or logged |
| auth | 2 | | it changes login, sessions, tokens, roles or a permission check |
| credentials | 2 | | it adds, moves, rotates or reads a secret or key, or changes where one is stored |
| security | 2 | | it changes a security control: crypto, sandboxing, validation at a trust boundary, CORS or CSP |
| compliance | 2 | yes | it touches a path under § Compliance paths |
| policy | 1 | yes | it changes a POLICY.md, the outcomes ledger, a workflow file or required check, a runner label or runner setup, branch protection, an agent instruction file (CLAUDE.md, AGENTS.md), or this pipeline's scripts |
| <startup_path> | 2 | | <it changes code that runs before the app can recover or update itself> |

## Compliance paths
- `<glob>`: <the rule or regulation that pins it>      <!-- or: - none -->

## Classifiers
<!-- A yes asks for one human. End a question with "(asks for 2)" to ask for two. -->
- risk: If this change is wrong, could it harm users or their data in a way a revert does not undo?
- architecture: Does it break an invariant listed here, or join parts § System keeps apart?
  - <invariant>
- decisions: Does it settle a product or UX question that no code, doc or earlier ruling already answers?

## Break glass
<!-- Declared by the owner during an incident, for one PR. tests and scope always run. -->
- waivable: <none | security | …>      <!-- signals that may wait until after landing -->

## Signals
| Name | Source |
| --- | --- |
| tests | <command, or "every workflow run on the head SHA"> |
| review | one full review at the head SHA |
| security | <scanner command or skill> |
| scope | the diff stays inside the order's scope |
| second_review | an independent review on another model family; required when a seat is short |

## Lanes
- worker: Antigravity, Neon model, highest effort
- reviewer: fresh-context Claude agent, read-only

## Runners
- pool: self-hosted, labels <labels>     <!-- or: GitHub-hosted -->
- slots: <n>                             <!-- jobs the pool runs at once -->
- when the pool is down: <hold | run `<command>` on the same head>

## Landing
- branch: <main>       <!-- merges here reach the dev server -->
- merge: <squash>
- check: <command or URL probe that proves the dev site is healthy; the repo's check command on the landed SHA where there is no dev site>

## Baselines
| Metric | Target | Window |
| --- | --- | --- |
| open outcomes from 0_HUMAN landings | 0 | always |
| reverts with no outcome row | 0 | always |
| reverts per 1,000 landed changes | ≤ <N> | 30 days, judged at <M> landed changes or more |
| review rounds, 95th percentile | ≤ 2 | 30 days |
| classifier recall on outcome rows | ≥ <X>% | every policy edit |
| clean sample still at 0_HUMAN | ≥ <Y>% | every policy edit |

## Outcomes
- ledger: policy/outcomes.jsonl
```

## `policy` mode

1. Read the repo: its README, `CLAUDE.md` / `AGENTS.md`, entry points, data stores, payment and auth code, deploy config, and the last 90 days of `git log` on the default branch.
2. Write § System from what the code does. Name concrete behaviours ("charges a card at order close", "boots the kiosk before the updater runs"); a new engineer should learn the product's risks from these paragraphs.
3. Fill § Humans with the handle of the owner who asked, and ask them whether a second person approves changes. One human is a valid policy: the gate reports a class-2 change as one seat short and asks for `second_review` instead.
4. Fill § Signals, § Runners and § Landing from the commands and workflows the repo already runs. For § Runners read every job's `runs-on` and any `vars.*` fallback; a self-hosted pool brings in [runners.md](runners.md). For `security`, name the scanner the repo already runs (recommend `actionlint` + `zizmor` required workflow checks via `pr-monitor`'s `assets/ci-hardening.workflow.yml`, plus `pr-pilot harden` locally). Where it runs none, write in a security review of the diff at the head SHA by the host's own tool (in Claude Code, the `security-review` skill). Also recommend auditing default-branch Rulesets / Branch Protection (`pr-pilot harden --repo OWNER/NAME --check-protection`: required status checks including `actionlint` and `zizmor`, >= 1 human approval, dismiss stale approvals, no agent admin bypass, block force pushes; see `pr-monitor/references/ci-stack-setup.md`). A value the repo cannot supply (slots, the merge method, a baseline target) gets your recommendation. List every such choice in the delivery note, so the owner approves each one knowingly. A signal left as `<none yet>` reads `not_run` at the gate, which blocks every landing until it has a source.
5. Add a nested file only where a subtree's answers differ: a billing service that needs a stricter classifier question, a docs folder whose `architecture` question does not apply.
6. Create the outcomes ledger and backfill it from the same 90 days ([outer-loop.md](outer-loop.md) § Outcomes), so `gate.py health` starts from recorded history.
7. Deliver. The operator writes these files itself; no worker order is needed. Commit them on a branch (`chore/policy`), with `RUN` named `policy-<date>`. Where the repo has a remote, open the PR and take it through inner-loop steps 4–8: the `policy` floor gives it the owner seat. Send the owner the delivery note: the branch and SHA, what `setup` printed before and after, each choice you made for them with its reason, and each open question with your recommended answer. The files decide nothing until the owner approves and they land.

Done when, on the policy branch, `git ls-files -z | python3 <skill-dir>/scripts/gate.py policy-chain -z --root <repo>` shows no uncovered path, every `<…>` is replaced or reported as an open question, and `python3 <skill-dir>/scripts/gate.py setup --ref <the policy branch> --since "90 days ago"` prints `ready: true` or each entry in `missing` is put to the owner with a recommended answer. After the owner lands it, run `setup` once more against the default branch.

## When a part keeps reading as risky

A part that keeps classifying higher than it should is a design finding. The usual cause is risk spread wide: code that every feature loads on the startup path makes every feature's bug a startup crash. Record it as an outcome row with `miss: design`, open an issue to isolate the risky core, and keep the floor until that lands. Then lower the floor with replay evidence.

## Changing policy

- Every edit to a POLICY.md, a classifier question or the outcomes ledger takes the `policy` floor and moves through the pipeline like code.
- Tightening lands on the owner's approval alone. Loosening also carries its replay numbers ([outer-loop.md](outer-loop.md) § Replay) in the PR body.
- An edit takes effect when it reaches the default branch; the gate reads policy from the base, so a PR is judged by the policy it would change, not by its own copy.
