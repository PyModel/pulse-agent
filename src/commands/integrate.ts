// SPDX-License-Identifier: MIT
import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  PROTOCOL_SCHEMA_VERSION,
  emitCommandError,
  formatValidatedJson,
} from "../core/protocol.js";
import { listBuiltinAgents } from "../drivers/registry.js";
import { VERSION } from "../version.js";

const SAFE_COMMAND_RE = /^[a-zA-Z0-9._/@:+-]+$/;

export const IntegrateOutputSchema = z
  .object({
    schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
    version: z.string(),
    cli_path: z.string(),
    builtin_agents: z.array(z.string()),
    mcp: z
      .object({
        mcpServers: z
          .object({
            pulse: z
              .object({
                command: z.string(),
                args: z.array(z.string()),
              })
              .strict(),
          })
          .strict(),
      })
      .strict(),
    skill_markdown: z.string(),
  })
  .strict();

export interface ResolveCliOptions {
  baseDir?: string;
}

export function resolvePulseCliPath(options?: ResolveCliOptions): string {
  const here = options?.baseDir ?? dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "cli.js"), // bundled dist/chunk-*.js -> dist/cli.js
    resolve(here, "../../dist/cli.js"), // source src/commands/integrate.ts -> dist/cli.js
    resolve(here, "../cli.ts"), // source fallback before build (requires bun)
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return realpathSync(candidate);
  }
  throw new Error("Pulse CLI entrypoint not found. Run 'bun run build:pulse' first.");
}

function validateCliCommand(command: string): void {
  if (!SAFE_COMMAND_RE.test(command) || command.startsWith("-")) {
    throw new Error(
      "Invalid --command: must be a single safe executable name or path without whitespace or shell metacharacters",
    );
  }
}

export function buildSelfContainedSkill(cliCommand = "pulse"): string {
  validateCliCommand(cliCommand);
  const agents = listBuiltinAgents().join(", ");
  return `---
name: pulse
version: ${VERSION}
description: Take a repository change or GitHub PR through local CI, verified root-cause repairs, review triage, bounded waiting and head-pinned approval gates. Works with any CLI coding agent via CLI JSON/NDJSON or stdio MCP.
---

# Pulse Agent

Use \`${cliCommand}\` via shell (with \`--output json\` or \`--output ndjson\`) or connect the stdio MCP server (\`${cliCommand} mcp\`).

## Safety invariants (non-negotiable)

1. Never report missing, skipped, neutral, or filtered required checks as passing.
2. Never accept stale verification evidence from a previous commit SHA or edited tree.
3. Never weaken tests, loosen lint/schema bounds, or edit CI/policy controls to go green.
4. Validate reviewer findings against code or tests before editing.
5. Revalidate all affected checks after every edit.
6. Use bounded waits (\`--wait\`, max 86400s) and controlled retries (\`--max-attempts\`).
7. Clean up only owned processes and locks; never delete locks by age alone.
8. Preserve unrelated user changes; require explicit \`--fix-path\` for commits.
9. Require explicit authorization before remote replies, thread resolution, push, release, or merge.

## Local CI validation

1. Run \`${cliCommand} doctor --output json\` to verify git, CI config, permissions, and available agents (${agents}, or custom agents in \`.pulse.yml\` / \`--agent-cmd\`).
2. Preview runnable jobs (side-effect-free): \`${cliCommand} run --dry-run --jobs NAMES --output json\`.
3. Verify without editing: \`${cliCommand} run --jobs NAMES --max-attempts 1 --output json\`.
4. Stream live machine events: \`${cliCommand} run --jobs NAMES --max-attempts 1 --output ndjson\`.
5. Delegate local repair with any CLI coding agent:
   - Built-in preset: \`${cliCommand} run <agent> --jobs NAMES --max-attempts 2 --output json\`
   - Arbitrary custom CLI: \`${cliCommand} run custom --agent-cmd "my-cli --fix {prompt}" --jobs NAMES --max-attempts 2 --output json\`
   - Or declare \`agents:\` in \`.pulse.yml\` with \`binary\`, \`fix_args\`, \`read_only_args\`, and \`prompt_mode\` (\`arg\` or \`stdin\`).

## Pull request inspection, bounded wait, and approval gates

1. Inspect PR status: \`${cliCommand} pr OWNER/REPO NUMBER\` (add \`--output ndjson\` for live wait events).
2. Wait boundedly with an approval gate: \`${cliCommand} pr OWNER/REPO NUMBER --wait 900 --gate /path/to/evidence.json\`.
3. Evaluate approval gates offline or verify against GitHub (pure TypeScript, no Python required):
   - \`${cliCommand} gate /path/to/evidence.json\` (or \`-\` for stdin, or \`${cliCommand} gate decide /path/to/evidence.json --verify-pr\`)
   - \`${cliCommand} gate policy-chain --root . path/to/file.ts\`
   - \`${cliCommand} gate health --repo . --branch main\`
   - \`${cliCommand} gate setup --repo . --ref origin/main\`
4. Reproduce and repair a failed check in a clean checkout at the PR head:
   \`${cliCommand} pr OWNER/REPO NUMBER --fix <agent> --check NAME --job FILE:ID --files PATH\`.
   Exit 1 with \`status: "local_candidate"\` means local verification passed; review the diff, run full checks, and get authorization before publishing.

## MCP integration

Start the stdio MCP server with \`${cliCommand} mcp\`. Available tools:
- \`pulse_doctor\`, \`pulse_list_agents\`, \`pulse_list_jobs\`, \`pulse_dry_run\`, \`pulse_run\`, \`pulse_generate\`, \`pulse_history\`
- \`pulse_pr_status\`, \`pulse_gate_decide\`, \`pulse_gate_policy_chain\`, \`pulse_gate_health\`, \`pulse_gate_setup\`
`;
}

export function buildMcpConfig(cliCommand?: string, options?: ResolveCliOptions) {
  if (cliCommand !== undefined) {
    validateCliCommand(cliCommand);
    return {
      mcpServers: {
        pulse: {
          command: cliCommand,
          args: ["mcp"],
        },
      },
    };
  }
  const cliPath = resolvePulseCliPath(options);
  // R101: Never emit `node .../src/cli.ts` (unrunnable under Node). Use `bun` when falling
  // back to unbuilt TypeScript source, or `node` for built `dist/cli.js`.
  const command = cliPath.endsWith(".ts") ? "bun" : "node";
  return {
    mcpServers: {
      pulse: {
        command,
        args: [cliPath, "mcp"],
      },
    },
  };
}

export interface IntegrateOptions {
  format: string;
  output: string;
  command?: string;
}

function validateIntegrateOptions(opts: IntegrateOptions): string | null {
  if (!["text", "json"].includes(opts.output)) return "Expected --output text|json";
  if (!["all", "skill", "mcp", "agents"].includes(opts.format)) {
    return "Expected --format all|skill|mcp|agents";
  }
  if (opts.output === "json" && opts.format !== "all") {
    return "--output json only supports --format all";
  }
  if (opts.command !== undefined) {
    try {
      validateCliCommand(opts.command);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }
  return null;
}

function printIntegrateText(
  format: string,
  mcp: ReturnType<typeof buildMcpConfig>,
  skill: string,
  builtin: string[],
): void {
  if (format === "skill") {
    process.stdout.write(skill);
    return;
  }
  if (format === "mcp") {
    console.log(JSON.stringify(mcp, null, 2));
    return;
  }
  if (format === "agents") {
    console.log(
      JSON.stringify(
        {
          schema_version: PROTOCOL_SCHEMA_VERSION,
          builtin_agents: builtin,
          custom_agent_config_example: {
            agent: "my-cli",
            agents: {
              "my-cli": {
                binary: "my-cli",
                fix_args: ["fix", "--prompt", "{prompt}"],
                read_only_args: ["ask", "--no-tools", "{prompt}"],
                prompt_mode: "arg",
                timeout_seconds: 600,
              },
            },
          },
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log("# Pulse Agent Integration\n");
  console.log("## MCP Server Config\n```json");
  console.log(JSON.stringify(mcp, null, 2));
  console.log("```\n");
  console.log("## Built-in Agent Presets\n");
  console.log(builtin.join(", "));
  console.log("\n## Self-Contained SKILL.md\n");
  process.stdout.write(skill);
}

export async function runIntegrateCommand(opts: IntegrateOptions): Promise<number> {
  const validationError = validateIntegrateOptions(opts);
  if (validationError) {
    const channel = ["text", "json"].includes(opts.output) ? opts.output : "text";
    emitCommandError(channel, validationError);
    return 2;
  }

  let cliPath: string;
  try {
    cliPath = resolvePulseCliPath();
  } catch (err) {
    emitCommandError(opts.output, err instanceof Error ? err.message : String(err));
    return 2;
  }
  const mcp = buildMcpConfig(opts.command);
  const skill = buildSelfContainedSkill(opts.command ?? "pulse");
  const builtin = listBuiltinAgents();

  if (opts.output === "json") {
    console.log(
      formatValidatedJson(
        IntegrateOutputSchema,
        {
          schema_version: PROTOCOL_SCHEMA_VERSION,
          version: VERSION,
          cli_path: cliPath,
          builtin_agents: builtin,
          mcp,
          skill_markdown: skill,
        },
        true,
      ),
    );
    return 0;
  }

  if (opts.command === undefined && cliPath.endsWith(".ts")) {
    console.error(
      "pulse integrate: dist/cli.js is not built yet; emitted 'bun' for src/cli.ts. Run 'bun run build:pulse' for Node.js MCP support.",
    );
  }
  printIntegrateText(opts.format, mcp, skill, builtin);
  return 0;
}
