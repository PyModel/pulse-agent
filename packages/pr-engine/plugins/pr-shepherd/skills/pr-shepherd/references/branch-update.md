# Branch update

Use this playbook for native GitHub stack layers only. Verify authority over every affected layer and branch before changing it. Never rewrite published history without authorization covering the targeted branches.

1. Verify the repository, stack ID, current PR heads, checkout target and update method. Confirm a clean worktree.
2. If the trusted `gh stack` extension is missing, check installation authority and provenance before adding it. If the stack is missing locally, verify the suggested `gh stack checkout` target before importing it.
3. Update the stack as a unit. If a rebase stops, inspect both changes, resolve each conflict and run `gh stack rebase --continue`. Avoid rebasing a single layer from its base alone.
4. Recheck each original remote head immediately before any authorized `gh stack push`. Stop if another contributor moved a branch. Verify every pushed SHA and refresh the stack evidence.
