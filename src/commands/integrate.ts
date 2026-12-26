// SPDX-License-Identifier: MIT
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  PROTOCOL_SCHEMA_VERSION,
  emitCommandError,
  formatValidatedJson,
} from "../core/protocol.js";
import { listBuiltinAgents } from "../drivers/registry.js";
import { findInstall } from "../install.js";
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
  // An update lives in a versioned directory that is removed later. Point clients at npm's copy.
  const install = options?.baseDir ? null : findInstall();
  const here =
    options?.baseDir ??
    (install ? join(install.root, "dist") : dirname(fileURLToPath(import.meta.url)));
  const candidates = [
    resolve(here, "cli.js"), // bundled dist/chunk-*.js -> dist/cli.js
    resolve(here, "../../dist/cli.js"), // source src/commands/integrate.ts -> dist/cli.js
    resolve(here, "../cli.ts"), // source fallback before build (requires bun)
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return realpathSync(candidate);
  }
  throw new Error("Pulse CLI entrypoint not found. Run 'npm run build:pulse' first.");
}

function validateCliCommand(command: string): void {
  if (!SAFE_COMMAND_RE.test(command) || command.startsWith("-")) {
    throw new Error(
      "Invalid --command: must be a single safe executable name or path without whitespace or shell metacharacters",
    );
  }
}

declare const __PULSE_SKILL__: string;

export function buildSelfContainedSkill(cliCommand = "pulse"): string {
  validateCliCommand(cliCommand);
  const skill =
    typeof __PULSE_SKILL__ === "string"
      ? __PULSE_SKILL__
      : readFileSync(new URL("../../skills/pulse/SKILL.md", import.meta.url), "utf8");
  // Only replace shell invocations. Resource URIs, MCP tool names and frontmatter stay stable.
  return skill.replace(/`pulse(?=[ `])/g, () => `\`${cliCommand}`);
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
      "pulse integrate: dist/cli.js is not built yet; emitted 'bun' for src/cli.ts. Run 'npm run build:pulse' for Node.js MCP support.",
    );
  }
  printIntegrateText(opts.format, mcp, skill, builtin);
  return 0;
}
