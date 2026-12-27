# Follow one pull request

Use `pulse follow` on github.com when a trusted operator can name the PR, its original head, the allowed edits and the evidence producer. It follows one PR until it finishes, loses authority, hits a blocker or reaches its deadline.

1. Install Pulse, Node 24+, Git, Bash and `gh` on a disposable, trusted host. Use a dedicated GitHub identity without bypass permission. Verify its Git author settings and access to the repository. Use short-lived credentials with only the permissions needed for the selected operations.
2. Use an open, same-repository, non-draft PR with an unprotected source branch. Exclude forks, stacked PRs, release automation and changes with unauthorized deployment effects. Disable competing automation for this PR. A running Steward or existing auto-merge request prevents a new write.
3. Require named checks from specific GitHub Apps on the target. For direct merges require strict up-to-date protection. For queue merges enable the queue with `ALLGREEN` and run the required checks on `merge_group` as well as `pull_request`. Configure server rules to enforce required reviews and conversation resolution. Scope write credentials so they cannot bypass those rules.
4. Supply a trusted policy producer as described below. Save a private JSON plan outside every checkout and outside the working directory. Use an absolute path, mode 0600 and an operator-owned directory. Never let the PR supply the plan, policy program or credentials.

## Plan and commands

Replace every example identifier. Check the repository ID with `gh api repos/owner/demo --jq .id`. Get the exact head, branch and base from `gh pr view 42 -R owner/demo --json headRefOid,headRefName,baseRefName`. Get check names and App IDs from the head's check runs. Confirm them against target branch rules.

```json
{
  "version": 1,
  "repo": "owner/demo",
  "repositoryId": 123456,
  "pr": 42,
  "head": "1111111111111111111111111111111111111111",
  "branch": "fix/parser",
  "base": "main",
  "actor": "operator",
  "checks": [
    {
      "name": "Verify",
      "appId": 15368,
      "repair": { "job": "ci.yml:verify", "files": ["src/parser.ts"] }
    },
    { "name": "Pulse policy", "appId": 7654321 }
  ],
  "verify": ["npm ci --ignore-scripts", "npm run verify"],
  "collector": { "check": "Pulse policy" },
  "maxRounds": 3,
  "postMergeChecks": ["Verify"]
}
```

```sh
PLAN="$HOME/.config/pulse/42.json"
HEAD_SHA=1111111111111111111111111111111111111111
pulse follow owner/demo 42 --plan "$PLAN" --expect-head "$HEAD_SHA" --output ndjson
```

With no write flags, Pulse observes the PR and evaluates the live gate. For read-only monitoring without a plan use `pulse pr`. Choose the two write flags independently. For example, with authority for both actions on this PR, run

```sh
pulse follow owner/demo 42 --plan "$PLAN" --expect-head "$HEAD_SHA" \
  --push codex --merge squash --wait 3600 --output ndjson
```

- `--push AGENT` authorizes the selected built-in agent and normal pushes of verified repairs. Check provider access and spending limits first. Each repair attempt consumes one round, even after a crash. The default limit is three and the maximum is ten.
- `--merge squash|merge|rebase|queue` authorizes one route. It also covers the verified descendants created by this loop when combined with `--push`. Never supply the flag if that scope exceeds the grant. A queue request has no direct fallback.
- `--wait` sets an overall deadline in seconds, from 1 to 86400, default 1800. An existing `--subscription ID` can wake a CI poll early. The periodic reads continue. Use `--output json` for only the final record.
- List every protected check and its App. Names must be unique. Only a mapped failed Actions job with matching workflow, suite, run, attempt and head can trigger a repair. Map the actual job ID after the colon. Use tracked source files only. Keep tests, policy, automation, generated outputs and dependencies outside the edit list.
- The local runner must reproduce the failed job on the original commit and pass it after editing. The workflow must match the base version. Run the complete applicable suite in `verify`. Each command runs in a new shell on the same clean candidate checkout. Include dependency installation if needed. The verification environment has no inherited GitHub credentials. The publisher builds a commit from the selected files and checks the advertised remote tip during a normal push.
- CI must run on agent pushes. GitHub commonly suppresses events from `GITHUB_TOKEN`. Use a dedicated, authorized credential that starts CI. Missing checks cannot pass.

## Independent policy evidence

The [gate input](policy/gate.md) carries repository policy, risk, tests, review, security, scope and any required approvals. Start with the [shape example](../examples/gate-input.example.json). Supply the exact `repo` and a nonempty `source` for every signal. Produce decisions from current evidence. Do not reuse example answers. Pulse rejects active waivers, session approvals and stale revisions. It checks the live GitHub review state and requires two matching observations around the gate.

Choose one producer.

- **Dedicated GitHub App.** Use the object form of `collector` above. Configure an independent App that evaluates policy from the trusted base and publishes a successful check for the PR head. Its check summary must contain only JSON. Include `version` equal to 1, `producer`, `head_sha`, `base_sha`, `policy_sha` equal to the base SHA, the complete `gate` object and `check_ids`. Map every other planned check name to the exact GraphQL check run ID it assessed, for example `{"Verify":"CR_example"}`. Refresh the summary after any prerequisite rerun. A generic green job or a check that prints PR-controlled text cannot serve as the producer.
- **Trusted local collector.** Set `collector` to the absolute path of an operator-owned executable script outside Git checkouts, mode 0700. Remove the policy App entry if it is not required. Pulse runs the script without arguments in its directory. It passes PATH, HOME and GitHub host and prompt settings. Read one JSON request from stdin with `version`, `repo`, `repositoryId`, `pr`, `branch`, `base`, `base_sha`, `head_sha`, `evidence` and `observation`. Verify evidence and evaluate policy for that exact candidate. Return the same JSON envelope as the App, replacing `check_ids` with the request's `observation` digest. Exit zero within 120 seconds and keep stdout below 1 MiB. The digest binds the response to the request. Trust comes from the installed verifier.

Pulse provides the adapters and policy evaluator. The operator supplies the independent review and security evidence. No model can grant itself a merge. Run only on trusted code. A separate checkout and a reduced environment do not isolate a hostile process running as the same OS user.

## Results and recovery

Exit zero means `ready` without a merge grant or `merged` after remote confirmation. The latter requires the actual merged commit on the target branch. GitHub enforces queue checks on its temporary merge group. Pulse does not count enqueueing as a merge. Optional `postMergeChecks` use names from the plan. They require GitHub Actions checks from a `push` workflow on the target branch at the merged SHA. A passing merge group at that same SHA cannot satisfy them. A failure reports `post_merge_failed` and the SHA. The merge already happened. Pulse never attempts a rollback.

Treat other outcomes as incomplete. Investigate the final detail, head, number of rounds, pending action and merged SHA. For changed reviews or an unmapped failure, fix the blocker outside the loop. Pulse does not post, approve or resolve threads. It blocks incomplete check pages, ambiguous sources, skipped, cancelled or neutral checks. Large PRs with more than 100 current check runs or incomplete review evidence can require manual handling.

Stop with an interrupt or apply the `pulse-follow-stop` label through an authorized channel. A stop cannot undo a submitted write or remove an existing queue entry. GitHub pins the head at submission. It has no equivalent expected-base argument. Keep strict protection or the protected queue in force. A final read cannot eliminate races with later changes to rules, labels or reviews.

The journal in `~/.local/state/pulse-agent/follow` locks one PR for this account on this host. Use one designated process and host per PR. Keep state across restarts. Resume with the same plan and original SHA. Omit both write flags for observation. Pulse records intent before writing. It adopts only the exact expected pushed commit and checks the merge against the current branch. An uncertain outcome stays pending. Inspect GitHub and the journal before retiring unresolved state. Never clear a pending intent to retry blindly.
