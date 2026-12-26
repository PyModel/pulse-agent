# Pulse Agent PR engine

This private workspace implements pull request monitoring, GitHub transports, review triage, stacks and merge queues for [Pulse Agent](../../README.md). Build it from the repository root with `bun run build`.

Run `pulse pr OWNER/REPO NUMBER` for isolated observation. Run `pulse engine playbook` for offline procedures. Advanced commands and `pulse engine mcp` can load repository code and change GitHub state. Use them only in a trusted checkout with authority for those actions.

See the [engine reference](docs/README.md), [behavior catalog](docs/handled-cases.md), [API](docs/api.md) and [development guide](../../CONTRIBUTING.md).
