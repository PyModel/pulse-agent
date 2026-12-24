// SPDX-License-Identifier: MIT
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { PROTOCOL_SCHEMA_VERSION, formatValidatedJson } from "../core/protocol.js";
import { listBuiltinAgents } from "../drivers/registry.js";
import { VERSION } from "../version.js";

export const IntegrateOutputSchema = z.object({
  schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
  version: z.string(),
  cli_path: z.string(),
  builtin_agents: z.array(z.string()),
  mcp: z.object({
    mcpServers: z.object({
      pulse: z.object({
        command: z.string(),
        args: z.array(z.string()),
      }),
    }),
  }),
  skill_markdown: z.string(),
});

export function resolvePulseCliPath(): string {
  const here = fileURLToPath(import.meta.url);
  const candidate = resolve(here, "../../dist/cli.js");
  if (existsSync(candidate)) return realpathSync(candidate);
  return resolve(here, "../cli.js");
}

export function buildSelfContainedSkill(cliCommand = "pulse"): string {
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
2. Preview runnable jobs: \`${cliCommand} run --dry-run --jobs NAMES --output json\`.
3. Verify without editing: \`${cliCommand} run --jobs NAMES --max-attempts 1 --output json\`.
4. Stream live machine events: \`${cliCommand} run --jobs NAMES --max-attempts 1 --output ndjson\`.
5. Delegate local repair with any CLI coding agent:
   - Built-in preset: \`${cliCommand} run <agent> --jobs NAMES --max-attempts 2 --output json\`
   - Arbitrary custom CLI: \`${cliCommand} run custom --agent-cmd "my-cli --fix {prompt}" --jobs NAMES --max-attempts 2 --output json\`
   - Or declare \`agents:\` in \`.pulse.yml\` with \`binary\`, \`fix_args\`, \`read_only_args\`, and \`prompt_mode\` (\`arg\` or \`stdin\`).

## Pull request inspection, bounded wait, and approval gates

1. Inspect PR status: \`${cliCommand} pr OWNER/REPO NUMBER\`.
2. Wait boundedly with an approval gate: \`${cliCommand} pr OWNER/REPO NUMBER --wait 900 --gate /path/to/evidence.json\`.
3. Evaluate approval evidence offline (pure TypeScript, no Python required): \`${cliCommand} gate /path/to/evidence.json\` (or \`-\` for stdin).
4. Reproduce and repair a failed check in a clean checkout at the PR head:
   \`${cliCommand} pr OWNER/REPO NUMBER --fix <agent> --check NAME --job FILE:ID --files PATH...\`.
   Exit 1 with \`status: "local_candidate"\` means local verification passed; review the diff, run full checks, and get authorization before publishing.

## MCP integration

Start the stdio MCP server with \`${cliCommand} mcp\`. Available tools:
- \`pulse_doctor\`, \`pulse_list_agents\`, \`pulse_list_jobs\`, \`pulse_run\`, \`pulse_history\`
- \`pulse_pr_status\`, \`pulse_gate_decide\`, \`pulse_gate_policy_chain\`, \`pulse_gate_health\`, \`pulse_gate_setup\`
`;
}

export function buildMcpConfig(cliCommand?: string) {
  if (cliCommand) {
    return {
      mcpServers: {
        pulse: {
          command: cliCommand,
          args: ["mcp"],
        },
      },
    };
  }
  const cliPath = resolvePulseCliPath();
  return {
    mcpServers: {
      pulse: {
        command: "node",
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

export async function runIntegrateCommand(opts: IntegrateOptions): Promise<number> {
  if (!["all", "skill", "mcp", "agents"].includes(opts.format)) {
    console.error("Expected --format all|skill|mcp|agents");
    return 2;
  }
  if (!["text", "json"].includes(opts.output)) {
    console.error("Expected --output text|json");
    return 2;
  }
  const cliPath = resolvePulseCliPath();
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

  if (opts.format === "skill") {
    process.stdout.write(skill);
    return 0;
  }
  if (opts.format === "mcp") {
    console.log(JSON.stringify(mcp, null, 2));
    return 0;
  }
  if (opts.format === "agents") {
    console.log(
      JSON.stringify(
        {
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
    return 0;
  }

  console.log("# Pulse Agent Integration\n");
  console.log("## MCP Server Config\n```json");
  console.log(JSON.stringify(mcp, null, 2));
  console.log("```\n");
  console.log("## Built-in Agent Presets\n");
  console.log(builtin.join(", "));
  console.log("\n## Self-Contained SKILL.md\n");
  process.stdout.write(skill);
  return 0;
}
