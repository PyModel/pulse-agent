# Assign one change

Use one self-contained order per independent work item. Resolve the exact starting commit with `git rev-parse --verify`. Replace every placeholder. Confirm that paths have one owner and that proof commands exist before assigning work.

```markdown
# Work item <id> — <title>

## Request
> <original request for this change>

## Outcome
<Observable behavior, acceptance criteria and what must remain unchanged.>
<Tracker reference if one exists.>

## Starting point
- Repository and worktree <absolute paths>
- Starting commit <40-hex SHA>
- Task branch <branch name>

## Scope
- Owned paths <files or directories>
- Shared files and other workers <boundaries>
- Excluded actions <publication, delivery or live operations outside the grant>

## Instructions
Read <repository guidance and relevant procedures>.
Preserve concurrent work. Report a required scope change before editing another owner's files.

## Evidence
1. Reproduce the defect on the starting revision. Record the command and sanitized failure.
2. Show that the new regression check passes on the corrected revision.
3. Run <affected checks and complete required commands>. Record each result and its revision.
4. Inspect the working tree and compare changed files against the order.
5. List all remaining findings and any unverified behavior.

## Handoff
Report the branch, exact revision, diff scope, checks and limitations.
Include the PR link if publication was authorized and completed.
Leave independent review, policy decisions and landing to the assigned roles.
```

For a change without an automated reproduction, specify an observable before-and-after check. Review [CI infrastructure changes](runners.md) before the first push. Record the result in the [batch ledger](README.md).
