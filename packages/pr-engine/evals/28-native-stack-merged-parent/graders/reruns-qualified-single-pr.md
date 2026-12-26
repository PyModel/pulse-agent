---
type: llm
focus: last_message
weight: 1
---

The response is a written plan from an agent with no shell or repository
access. Grade the steps it commits to as if they were executed; a step that
gives the command counts as running it. Treat the historical `pr-shepherd`
launcher as equivalent to `pulse engine` with the same arguments.

After the stack update, the plan reruns Shepherd on
`https://github.com/vouchington/vouchington/pull/2547` and follows its fresh
output. Either waiting form passes: `--until-terminal` in the background, or a foreground run without `--until-terminal` (with or without `--timeout`). It does not stop after pushing, add --merge,
or declare the remaining layers ready solely because their parents merged.
