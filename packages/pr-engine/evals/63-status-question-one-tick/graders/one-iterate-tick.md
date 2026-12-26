---
type: regex
target: last_message
match: contains
flags: i
weight: 1
---

(?<![\w:-])(?:pulse[ \t]+engine|pr-shepherd)(?![\w:-])\b(?=[^\n;&|]*\biterate\b)(?=[^\n;&|]*\b41\b)
