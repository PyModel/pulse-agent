---
type: regex
target: last_message
match: contains
flags: i
weight: 1
---

(?<![\w:-])(?:pulse[ \t]+engine|pr-shepherd)(?![\w:-])(?!(?:[^\n;&|\x60]|\\\n)*?(?:https?://|#\d|(?<!--timeout)(?:[^\S\n]|\\\n)\d+(?![^\s;&|\x60])))(?:[^\S\n]|\\\n)+--|(?:^|\n)[^\S\n]*(?:\$[^\S\n]+)?(?:(?:pnpm[^\S\n]+exec|npx)[^\S\n]+)?(?<![\w:-])(?:pulse[ \t]+engine|pr-shepherd)(?![\w:-])[^\S\n]*(?:\n|$)|\b(?:run|runs|execute|executes|invoke|invokes|start|starts)[^\S\n]+\x60(?:(?:pnpm[^\S\n]+exec|npx)[^\S\n]+)?(?<![\w:-])(?:pulse[ \t]+engine|pr-shepherd)(?![\w:-])\x60(?![^\n]*?(?:https?://|#\d|\bPR[^\S\n]*\d))
