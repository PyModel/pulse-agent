---
type: regex
target: last_message
match: contains
flags: i
weight: 1
---

(?<![\w:-])(?:pulse[ \t]+engine|pr-shepherd)(?![\w:-]) stack\s+\S*pull/42(?![0-9])[^\n]*--merge-through\s+\S*pull/42(?![0-9])
