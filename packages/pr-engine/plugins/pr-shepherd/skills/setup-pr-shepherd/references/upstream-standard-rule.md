# Propose a bundled Pulse Agent rule

Use a local draft when many repositories would benefit from the same rule. Verify `classify.standard` has no equivalent. Obtain explicit authorization for the target and purpose before publishing an issue or PR.

1. Check existing proposals with `gh issue list --repo PyModel/pulse-agent --search "<bot login> in:title,body" --state all`. Report any existing match.
2. Record the bot login, `authorType`, item `kind`, frequency and why the recurring message has no actionable feedback.
3. Remove secrets, private names, internal URLs and unrelated details. Include a tested [classifier](classifiers.md), a representative sanitized input and a negative example that must stay visible.
4. Share the draft for review. For an authorized issue, use `gh issue create --repo PyModel/pulse-agent --title "<title>" --body-file <file>` with the reviewed file. For a PR, change and test the bundled rules in the Pulse Agent checkout.
5. Verify and report any resulting URL. Keep the local rule while the proposal is pending.
