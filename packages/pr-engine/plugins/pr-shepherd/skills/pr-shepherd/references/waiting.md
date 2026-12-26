# Waiting

Use one poller per selection. Confirm automation authority before starting a poll. For observation alone, use `pulse pr OWNER/REPO NUMBER --wait 900` within the permitted time.

1. If your host wakes you on command completion and the user requested continued monitoring, run `pulse engine [PR ...] --until-terminal` in the background. This option ignores `--timeout`. Use a bounded poll instead when a deadline applies. Read the whole result when the command finishes.
2. Otherwise, run `pulse engine [PR ...] --timeout 270s` in the foreground. Choose a shorter timeout when needed. Leave at least 30 seconds in the host budget for the final status read. For a budget under a minute, use `--timeout 1s --interval 60s --debounce 0s` if the final read fits.
3. For single ticks or a cloud session, use the [Event loop](event-loop.md) procedure. On `WAIT` or `READY`, respect the returned delay and quota warnings. Keep retries within the task budget. Exit codes 10 through 17 describe engine results. Exit codes 64 and above indicate command errors. Check transient failures before retrying.
4. Before changing the selection or flags, verify that the previous poller you own has stopped. Keep other workers' sessions intact. Add merge flags only for an authorized target.
