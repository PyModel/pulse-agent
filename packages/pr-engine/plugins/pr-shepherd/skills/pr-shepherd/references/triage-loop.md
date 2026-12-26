# Triage loop

Use this procedure for a `[TRIAGE]` result with `--instructions playbook`. Validate all proposed commands against the user's authority and the current checkout.

1. Read and verify each review item. Reproduce a reported failure. Explain any rejected suggestion. Apply and test only the changes in scope.
2. For changed files, inspect the diff and run the repository's checks. Commit and push verified changes only to the authorized PR head. Follow the applicable branch-update procedure. Rewriting published history needs its own authorization.
3. Verify each proposed reply, dismissal, resolution or minimization. Check the exact ID, current head, target and content. Run `pulse engine apply review` only for authorized operations. Substitute the reviewed message as a single argument. After a push, `--require-sha HEAD` must resolve to the pushed SHA.
4. Rerun the same selection within the requested budget. Keep any unauthorized action pending. `[ESCALATE]` requests a decision and `[CANCEL]` ends polling this PR.
5. Read other named procedures with `pulse engine playbook "<name>"`.
