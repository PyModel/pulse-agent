// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { Command } from "commander";
import { runDoctorCommand } from "./commands/doctor.js";
import { runGenerateCommand } from "./commands/generate.js";
import { runHistoryCommand } from "./commands/history.js";
import { runIntegrateCommand } from "./commands/integrate.js";
import { runMcpCommand } from "./commands/mcp.js";
import { registerPr } from "./commands/pr.js";
import { runRunCommand } from "./commands/run.js";
import { isValidAgentName, listBuiltinAgents } from "./drivers/registry.js";
import { VERSION } from "./version.js";

function parseAgentArg(val: string): string {
  if (!isValidAgentName(val)) {
    throw new Error(`Invalid agent name: ${val}`);
  }
  return val;
}

const program = new Command();

program
  .name("pulse")
  .description("Run local CI, repair failures and check PR readiness.")
  .version(VERSION);

registerPr(program);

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
  .option("--repo <path>", "Repository root path", ".")
  .option("--max-attempts <n>", "Maximum runs per job including verification", (v) => Number(v), 3)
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
    "--fix-path <paths...>",
    "Exact repository-relative files authorized for automatic commit or push",
  )
  .option("--push", "Push verified fixes after a successful run")
  .option("--watch-fix", "Enable local fixes in watch mode", false)
  .option("--no-push", "Disable pushing fixes")
  .option("--watch", "Watch mode: re-run on file changes", false)
  .option(
    "--debounce <seconds>",
    "Seconds of quiet before re-running in watch mode",
    (v) => Number(v),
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
      repo: opts.repo,
      maxAttempts: fromCli("maxAttempts", opts.maxAttempts),
      output: opts.output,
      dryRun: opts.dryRun,
      failFast: opts.failFast,
      jobs: opts.jobs,
      push: fromCli("push", opts.push),
      commit: opts.commit,
      fixPaths: opts.fixPath,
      watch: opts.watch,
      watchFix: opts.watchFix,
      debounce: opts.debounce,
    });
    process.exit(code);
  });

program
  .command("generate")
  .description("Generate CI test/lint jobs using any CLI coding agent")
  .argument(
    "<agent>",
    "Agent preset, .pulse.yml agent, or 'custom' with --agent-cmd",
    parseAgentArg,
  )
  .option(
    "--agent-cmd <spec>",
    "Inline CLI agent command template or JSON spec (e.g. 'my-agent --ask {prompt}')",
  )
  .option("--repo <path>", "Repository root path", ".")
  .option("--output <format>", "Output format (text|json)", "text")
  .option("--dry-run", "Analyze repo without calling the LLM", false)
  .action(async (agent, opts) => {
    const code = await runGenerateCommand({
      agent,
      agentCmd: opts.agentCmd,
      repo: opts.repo,
      output: opts.output,
      dryRun: opts.dryRun,
    });
    process.exit(code);
  });

program
  .command("doctor")
  .description("Run environment diagnostics (runtime, CI config, agent CLI, permissions)")
  .option("--repo <path>", "Repository root path", ".")
  .option("--output <format>", "Output format (text|json)", "text")
  .action(async (opts) => {
    const code = await runDoctorCommand({ repo: opts.repo, output: opts.output });
    process.exit(code);
  });

program
  .command("history")
  .description("Show recent run history (compacted by streak)")
  .option("--repo <path>", "Repository root path", ".")
  .option("--job <name>", "Filter to a single job name")
  .option("--limit <n>", "Max finalized entries to show", (v) => Number.parseInt(v, 10), 50)
  .option("--output <format>", "Output format (text|json)", "text")
  .action(async (opts) => {
    const code = await runHistoryCommand({
      repo: opts.repo,
      job: opts.job,
      limit: opts.limit,
      output: opts.output,
    });
    process.exit(code);
  });

program
  .command("mcp")
  .description("Start the stdio MCP server so any MCP-capable coding agent can drive Pulse")
  .action(async () => {
    const code = await runMcpCommand();
    process.exit(code);
  });

program
  .command("integrate")
  .description("Export self-contained skill instructions, MCP config, and agent driver schema")
  .option("--format <kind>", "Export format (all|skill|mcp|agents)", "all")
  .option("--output <format>", "Output format (text|json)", "text")
  .option("--command <bin>", "Override pulse binary command name in generated config")
  .action(async (opts) => {
    const code = await runIntegrateCommand({
      format: opts.format,
      output: opts.output,
      command: opts.command,
    });
    process.exit(code);
  });

function formatError(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string") return err;
  return "unexpected error";
}

function fail(err: unknown): never {
  console.error(`pulse: ${formatError(err)}`);
  if (process.env.PULSE_DEBUG && err instanceof Error && err.stack) {
    console.error(err.stack);
  }
  process.exit(1);
}

process.on("unhandledRejection", fail);
process.on("uncaughtException", fail);

export function main(argv?: string[]) {
  program.parse(argv ?? process.argv);
}

main();
