# Create a PR

Use this procedure when the request covers publication of a PR. Confirm the push remote, base, branch and scope before publishing. Check whether a push or a merge can trigger a deployment or another external action. Stop that operation if its effects exceed the grant.

1. Group changes into independently reviewable PRs. Use the default branch as the base for independent work. Stack changes that depend on one another when the repository supports native stacks.
2. Review the diff and required checks. Commit only verified changes in scope. Preserve other contributors' work. Push normally to the authorized branch. Rewriting a published branch requires specific authorization, even with `--force-with-lease`.
3. For an ordinary PR, create it against the selected base and verify the resulting URL and head. For native stacks, use the trusted `gh stack` extension. Initialize the base with `gh stack init <branch>`, add dependent layers with `gh stack add <branch>` and use `gh stack submit --auto` only for verified, authorized layers. For an existing PR or stack, use `gh stack link <PR-or-stack-number> <new-branch>`. If the extension is missing, check installation authority and provenance before adding it.
4. If the repository does not support stacks, use independent PRs and sequence their integration. A failed command alone does not establish missing stack support.
5. For authorized automation, run `pulse engine` with the qualified PR URLs. For a native stack, run `pulse engine stack` with every owned layer. Leave merge flags off for PR creation alone.
6. If the user has separately authorized a stack merge, verify all included layers, their head SHAs and the repository gates. Use the single pinned `pulse engine apply merge` operation from the stack result. It can land all layers below the selected layer. Never merge a stack one layer at a time.
