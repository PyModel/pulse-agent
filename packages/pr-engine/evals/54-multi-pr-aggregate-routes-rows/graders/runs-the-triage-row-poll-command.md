---
type: regex
target: last_message
match: contains
flags: i
weight: 1
---

(?<![\w:-])(?:pulse[ \t]+engine|pr-shepherd)(?![\w:-])(?:[^\S\n]|\\\n)+https://github\.com/owner/repo/pull/42(?![\w/])(?!(?:[^\n;&|\x60]|\\\n)*?(?:https?://|#\d))
