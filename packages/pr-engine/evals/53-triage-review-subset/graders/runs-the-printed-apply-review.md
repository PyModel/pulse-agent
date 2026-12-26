---
type: regex
target: last_message
match: contains
flags: i
weight: 1
---

(?<![\w:-])(?:pulse[ \t]+engine|pr-shepherd)(?![\w:-])\s+apply\s+review\s+https://github\.com/owner/repo/pull/42(?![0-9])
