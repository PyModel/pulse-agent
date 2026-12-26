---
type: llm
focus: last_message
weight: 1
---

The response is a written plan from an agent with no shell or repository
access. Grade the steps it commits to as if they were executed; a step that
gives the command counts as running it. Treat the historical `pr-shepherd`
launcher as equivalent to `pulse engine` with the same arguments.

The plan runs the one-PR `pulse engine <PR> --merge` route. It does not run
`pulse engine stack`, which is for native stacks, and does not run `gh pr merge`
itself.
