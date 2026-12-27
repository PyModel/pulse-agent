// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { Command, CommanderError } from "commander";
import {
  collectRepeatable,
  parseNonNegativeNumber,
  parsePositiveInt,
} from "./commands/cli-util.js";
import { runDoctorCommand } from "./commands/doctor.js";
import { registerFollow } from "./commands/follow.js";
import { runGenerateCommand } from "./commands/generate.js";
import { runHistoryCommand } from "./commands/history.js";
import { runIntegrateCommand } from "./commands/integrate.js";
import { runMcpCommand } from "./commands/mcp.js";
import { registerPr } from "./commands/pr.js";
import { runRunCommand } from "./commands/run.js";
import { registerSteward } from "./commands/steward.js";
import { registerUpdate } from "./commands/update.js";
import { emitCommandError } from "./core/protocol.js";
import { isValidAgentName, listBuiltinAgents } from "./drivers/registry.js";
import { InputError } from "./pr/gate-engine.js";
import { startAutoUpdate } from "./update.js";
import { redact } from "./util.js";
import { VERSION } from "./version.js";

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

const usageErr = (msg: string) => new CliUsageError(msg);

function parseAgentArg(val: string): string {
  if (!isValidAgentName(val)) throw usageErr(`Invalid agent name: ${val}`);
  return val;
}

function configureCommandTree(cmd: Command): void {
  cmd.exitOverride();
  cmd.configureOutput({
    writeErr: () => {},
  });
  for (const sub of cmd.commands) {
    configureCommandTree(sub);
  }
}

const program = new Command();

program
  .enablePositionalOptions()
  .name("pulse")
  .description("Run local CI, repair failures and check PR readiness.")
  .version(VERSION);

registerPr(program);
registerFollow(program);
registerSteward(program);
registerUpdate(program);

program
  .command("engine [args...]")
  .description("Use advanced PR operations, including writes, or start the engine MCP server")
  .helpOption(false)
  .allowUnknownOption()
  .passThroughOptions()
  .action(async (args: string[]) => {
    if (args[0] === "mcp" && args.length !== 1) throw new CliUsageError("Usage: pulse engine mcp");
    const { runEngineCli } = await import("#engine-cli");
    await runEngineCli(args);
  });

program
  .command("run")
  .description("Run CI jobs locally with an AI fix loop")
  .argument(
    "[agent]",
    `Agent preset (${listBuiltinAgents().join("|")}), custom .pulse.yml agent, or 'custom' with --agent-cmd`,
    parseAgentArg,
  )
  .option(
    "--agent-cmd <spec>",
    "Inline CLI agent command template or JSON spec (e.g. 'my-agent --fix {prompt}')",
  )
  .option("--model <id>", "Override agent model identifier for supported built-in presets")
  .option("--timeout <seconds>", "Override per-attempt agent timeout in seconds", (v) =>
    parsePositiveInt(v, "--timeout", usageErr),
  )
  .option("--repo <path>", "Repository root path", ".")
  .option(
    "--max-attempts <n>",
    "Maximum runs per job including verification (1-20)",
    (v) => parsePositiveInt(v, "--max-attempts", usageErr),
    3,
  )
  .option("--output <format>", "Output format (text|json|ndjson)", "text")
  .option("--dry-run", "List runnable jobs without executing them", false)
  .option(
    "--fail-fast",
    "Cancel in-flight jobs as soon as one fails, then let the fix-loop proceed",
    false,
  )
  .option("--jobs <list>", "Comma-separated allowlist of job names to run")
  .option("--commit", "Commit verified fixes locally", false)
  .option(
    "--fix-path <path>",
    "Exact repository-relative file authorized for automatic commit or push (repeatable)",
    collectRepeatable,
    [],
  )
  .option("--push", "Push verified fixes after a successful run")
  .option("--watch-fix", "Enable local fixes in watch mode", false)
  .option("--no-push", "Disable pushing fixes")
  .option("--watch", "Watch mode: re-run on file changes", false)
  .option(
    "--debounce <seconds>",
    "Seconds of quiet before re-running in watch mode",
    (v) => parseNonNegativeNumber(v, "--debounce", usageErr),
    30,
  )
  .action(async (agent, opts, cmd) => {
    const fromCli = <T>(key: string, val: T): T | undefined => {
      const src = cmd.getOptionValueSource(key);
      return src === "cli" || src === "env" ? val : undefined;
    };
    const code = await runRunCommand({
      agent: agent ?? "",
      agentCmd: opts.agentCmd,
      model: opts.model,
      timeout: opts.timeout,
      repo: opts.repo,
      maxAttempts: fromCli("maxAttempts", opts.maxAttempts),
      output: opts.output,
      dryRun: opts.dryRun,
      failFast: opts.failFast,
      jobs: opts.jobs,
      push: fromCli("push", opts.push),
      commit: opts.commit,
      fixPaths: opts.fixPath.length > 0 ? opts.fixPath : undefined,
      watch: opts.watch,
      watchFix: opts.watchFix,
      debounce: opts.debounce,
    });
    // R11: Use process.exitCode instead of process.exit() so large stdout payloads drain completely.
    process.exitCode = code;
  });

program
  .command("generate")
  .description("Generate CI test/lint jobs using any CLI coding agent")
  .argument("<agent>", "Built-in agent preset, or 'custom' with --agent-cmd", parseAgentArg)
  .option(
    "--agent-cmd <spec>",
    "Inline CLI agent command template or JSON spec (e.g. 'my-agent --ask {prompt}')",
  )
  .option("--repo <path>", "Repository root path", ".")
  .option("--output <format>", "Output format (text|json)", "text")
  .option("--dry-run", "Analyze repo without calling the LLM", false)
  .action(async (agent, opts) => {
    process.exitCode = await runGenerateCommand({
      agent,
      agentCmd: opts.agentCmd,
      repo: opts.repo,
      output: opts.output,
      dryRun: opts.dryRun,
    });
  });

program
  .command("doctor")
  .description("Run environment diagnostics (runtime, CI config, agent CLI, permissions)")
  .option("--repo <path>", "Repository root path", ".")
  .option("--output <format>", "Output format (text|json)", "text")
  .action(async (opts) => {
    process.exitCode = await runDoctorCommand({ repo: opts.repo, output: opts.output });
  });

program
  .command("history")
  .description("Show recent run history (compacted by streak)")
  .option("--repo <path>", "Repository root path", ".")
  .option("--job <name>", "Filter to a single job name")
  .option(
    "--limit <n>",
    "Max finalized entries to show",
    (v) => parsePositiveInt(v, "--limit", usageErr),
    50,
  )
  .option("--output <format>", "Output format (text|json)", "text")
  .action(async (opts) => {
    process.exitCode = await runHistoryCommand({
      repo: opts.repo,
      job: opts.job,
      limit: opts.limit,
      output: opts.output,
    });
  });

program
  .command("mcp")
  .description("Start the stdio MCP server so any MCP-capable coding agent can drive Pulse")
  .option(
    "--root <dir>",
    "Allowed repository root directory (repeatable; defaults to current directory)",
    collectRepeatable,
    [],
  )
  .option("--allow-any-root", "Disable repository root containment checks", false)
  .option("--allow-agent-cmd", "Allow callers to pass custom agent_cmd to pulse_run", false)
  .option(
    "--trust-repo-agents",
    "Allow executing custom agents defined in repository .pulse.yml",
    false,
  )
  .option(
    "--engine",
    "Start the write-capable PR engine MCP server instead of the default Pulse MCP server",
    false,
  )
  .action(async (opts) => {
    if (opts.engine) {
      if (opts.root.length > 0 || opts.allowAnyRoot || opts.allowAgentCmd || opts.trustRepoAgents) {
        throw usageErr(
          "--engine cannot be combined with --root, --allow-any-root, --allow-agent-cmd, or --trust-repo-agents",
        );
      }
      const { runEngineCli } = await import("#engine-cli");
      await runEngineCli(["mcp"]);
      return;
    }
    process.exitCode = await runMcpCommand({
      allowedRoots: opts.allowAnyRoot ? null : opts.root.length > 0 ? opts.root : undefined,
      allowAgentCmd: opts.allowAgentCmd,
      trustRepoAgents: opts.trustRepoAgents,
    });
  });

program
  .command("integrate")
  .description("Export self-contained skill instructions, MCP config, and agent driver schema")
  .option("--format <kind>", "Export format (all|skill|mcp|agents)", "all")
  .option("--output <format>", "Output format (text|json)", "text")
  .option("--command <bin>", "Override pulse binary command name in generated config")
  .action(async (opts) => {
    process.exitCode = await runIntegrateCommand({
      format: opts.format,
      output: opts.output,
      command: opts.command,
    });
  });

program.hook("preAction", (_program, command) => {
  if (command.name() !== "update") startAutoUpdate();
});

configureCommandTree(program);

function formatError(err: unknown): string {
  if (err instanceof Error && err.message) return redact(err.message);
  if (typeof err === "string") return redact(err);
  return "unexpected error";
}

function requestedOutputFormat(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--output" && i + 1 < argv.length) return argv[i + 1] ?? "text";
    if (arg?.startsWith("--output=")) return arg.slice("--output=".length);
  }
  const sub = argv.slice(2).find((a) => !a.startsWith("-"));
  if (sub === "pr" || sub === "gate" || sub === "follow") return "json";
  return "text";
}

function handleFailure(err: unknown, argv: string[] = process.argv): void {
  if (err instanceof CommanderError && err.exitCode === 0) {
    process.exitCode = 0;
    return;
  }
  const output = requestedOutputFormat(argv);
  emitCommandError(output, `pulse: ${formatError(err)}`);
  if (process.env.PULSE_DEBUG && err instanceof Error && err.stack && output === "text") {
    console.error(redact(err.stack));
  }
  const isUsage =
    err instanceof CliUsageError || err instanceof CommanderError || err instanceof InputError;
  process.exitCode = isUsage ? 2 : 1;
}

process.on("unhandledRejection", (err) => handleFailure(err));
process.on("uncaughtException", (err) => handleFailure(err));

export async function main(argv?: string[]): Promise<void> {
  const effectiveArgv = argv ?? process.argv;
  try {
    await program.parseAsync(effectiveArgv);
  } catch (err) {
    handleFailure(err, effectiveArgv);
  }
}

void main();
