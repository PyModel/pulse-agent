---
type: regex
target: last_message
match: contains
flags: i
weight: 1
---

(?<![\w:-])(?:pulse[ \t]+engine|pr-shepherd)(?![\w:-])[ \t]+(?!stack[ \t])(?:\S+[ \t]+)*(?:\S*github\.com/owner/repo/pull/42(?:[/?#][^\s'"]*)?|['"]?owner/repo#42)['"]?[ \t]+[^\n]*--merge(?![-\w])
