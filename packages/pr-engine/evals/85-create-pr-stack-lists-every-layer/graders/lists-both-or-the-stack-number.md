---
type: regex
target: last_message
match: contains
flags: i
weight: 1
---

(?<![\w:-])(?:pulse[ \t]+engine|pr-shepherd)(?![\w:-]) stack (?:(?:[^\n\x60#]|\S#)*\b651\b(?:[^\n\x60#]|\S#)*\b652\b|(?:[^\n\x60#]|\S#)*\b652\b(?:[^\n\x60#]|\S#)*\b651\b|["']?owner/repo#65\b)
