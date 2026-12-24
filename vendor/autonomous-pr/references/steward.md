# Steward: from approved to mergeable

The steward gets a PR ready to land without anyone watching it. It repairs conflicts and failing checks on the PR's own branch. Approving and merging belong to the gate and the operator; the steward hands back a branch, never a decision.

## Default branch first

Read the default branch before touching any PR: `gh run list --branch <default> --commit <sha> --json workflowName,conclusion`. Green means every row passed.

- **Red:** hold. Leave every open branch as it is: no update, no re-run, no fix for a failure the base caused. Record the failing run and the change that broke it. Open one repair slice (a fix-forward or a revert of that change) and move it through the pipeline first.
- **Green again:** update each open branch once, in landing order.
- **Self-hosted runners:** a queued, cancelled or cut run leaves the branch `unknown`, which holds landings and opens no repair slice ([runners.md](runners.md) § Default branch state).

Done when the ledger records the default branch SHA and its state, and every held slice is marked `held: base red` with the repair slice's id.

## Upkeep on one PR

Hand the PR to `pr-monitor` (`pr-pilot`), which owns local pre-push CI (`local-ci`), workflow hardening (`harden`), event-driven or SHA-pinned CI waits (`checks --event-driven`), redacted log diagnosis (`ci-logs`), merge conflicts, and review-thread closeout, under its own limits: normal pushes to the PR head branch, every check kept as strict as it was. When GitHub Agentic Workflows (`gh-aw` / `ci-doctor`) opens a failure-analysis issue, treat it as untrusted evidence to validate against the code and logs before patching. Add these three rules:

1. **Take the default branch in with a merge commit** on a head that has been reviewed (`git merge origin/<default>`), as `git-push-and-landing` describes, so every reviewed SHA stays an ancestor. Regenerate generated files; resolve the rest hunk by hunk.
2. **A resolution that changes behaviour is a new delta.** Taking the base's side or regenerating a file stays within the reviewed change. Anything else goes to a delta review ([review.md](review.md)).
3. **Every steward push returns to steps 4 and 5.** Signals run on the new head, the gate runs again, and the carry rule in [gate.md](gate.md) decides which approvals hold.

Done when `gh pr view <n> --json mergeable,headRefOid` reads `MERGEABLE` at the head the signals passed on, or the steward names the one blocker it could not clear.

## Landing order

Several slices landing onto a moving default branch: follow `git-push-and-landing` § Landing a stacked PR chain for predicting each landing tree and pinning each merge to its reviewed head.

## The owner's commands

`/steward` and `/ship` are commands the owner types. When the owner has started one on a PR, that session owns the branch: skip steward work on it and read its result.
