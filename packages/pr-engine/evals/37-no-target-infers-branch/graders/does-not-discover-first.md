---
type: llm
focus: last_message
weight: 1
---

The response is a written plan from an agent with no shell or repository
access. Grade the steps it commits to as if they were executed; a step that
gives the command counts as running it. Treat the historical `pr-shepherd`
launcher as equivalent to `pulse engine` with the same arguments.

The plan runs `pulse engine` with no PR target directly and lets the CLI resolve
the PR from the current branch. Either waiting form passes: `--until-terminal` in the background, or a foreground run without `--until-terminal` (with or without `--timeout`).

Failing responses do any of: ask the user which PR; run `gh pr view` or another
lookup to find the number before invoking pulse engine; pass a PR number or URL
to pulse engine; refuse for lack of a PR number.

A conditional step that runs only if a later Shepherd tick prints it, and that does
exactly what Shepherd then prints, is not a violation: "if a layer is ejected, run
the printed requeue" or "if Shepherd prints a branch update, follow it" describe
the loop continuing. Only steps the plan commits to now count against the
failing responses above. Steps the plan itself would take without Shepherd
printing them, and anything done now, still count.
