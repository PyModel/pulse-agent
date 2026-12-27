// SPDX-License-Identifier: MIT
import type { Command } from "commander";
import {
  PROTOCOL_SCHEMA_VERSION,
  StewardEventSchema,
  formatValidatedJson,
} from "../core/protocol.js";
import { createDriver, isValidAgentName, resolveDriverSpec } from "../drivers/registry.js";
import { InputError } from "../pr/gate-engine.js";
import { isValidGitHubRepo, resolveGitHubHost } from "../pr/types.js";
import { type StewardResult, steward } from "../steward/steward.js";
import { redact, stripTerminalControl, which } from "../util.js";
import { bindSignalAbort, parseNonNegativeNumber, parsePositiveInt } from "./cli-util.js";

interface StewardCliOptions {
  pr?: number;
  agent: string;
  agentCmd?: string;
  model?: string;
  watch: boolean;
  interval: number;
  maxUsd?: number;
  dryRun: boolean;
  output: string;
}

const inputErr = (message: string) => new InputError([message]);

function pause(seconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, seconds * 1000);
    signal.addEventListener("abort", done, { once: true });
  });
}

function print(repo: string, result: StewardResult, output: string): void {
  const line =
    output === "ndjson"
      ? formatValidatedJson(
          StewardEventSchema,
          { schema_version: PROTOCOL_SCHEMA_VERSION, repo, ...result },
          false,
        )
      : `#${result.pr} ${result.status}: ${stripTerminalControl(result.detail).replace(/\s+/g, " ")}`;
  process.stdout.write(`${line}\n`);
}

async function runSteward(repo: string, opts: StewardCliOptions): Promise<void> {
  if (!isValidGitHubRepo(repo)) throw inputErr("Expected owner/repo");
  if (!["text", "ndjson"].includes(opts.output)) throw inputErr("Expected --output text|ndjson");
  const agent = opts.agentCmd ? "custom" : opts.agent;
  if (!isValidAgentName(agent)) throw inputErr(`Invalid agent name: ${agent}`);
  // The pull request's own .pulse.yml must never choose what runs here.
  const driver = createDriver(agent, null, opts.agentCmd, { trustRepoAgents: false });
  if (!driver) throw inputErr(`Unknown agent: ${agent}`);
  const binary = resolveDriverSpec(agent, null, opts.agentCmd)?.binary;
  if (binary && !which(binary)) throw inputErr(`Agent not found on PATH: ${binary}`);
  const controller = new AbortController();
  const { getSignalCode, unbind } = bindSignalAbort(controller);
  const { signal } = controller;
  const spent = { usd: 0 };
  const host = resolveGitHubHost();
  const { pr, model, dryRun, maxUsd } = opts;
  try {
    for (let last = new Map<number, string>(); ;) {
      let failed = false;
      try {
        const seen = new Map<number, string>();
        const run = steward({ repo, host, pr, driver, model, dryRun, maxUsd, signal }, spent);
        for await (const result of run) {
          const line = `${result.status}: ${result.detail}`;
          seen.set(result.pr, line);
          failed ||= result.status === "failed";
          // While watching, report changes only.
          if (last.get(result.pr) !== line) print(repo, result, opts.output);
        }
        last = seen;
      } catch (error) {
        if (signal.aborted) break;
        if (!opts.watch) throw error;
        console.error(`pulse: ${redact(error instanceof Error ? error.message : String(error))}`);
      }
      if (!opts.watch) {
        process.exitCode = failed ? 1 : 0;
        break;
      }
      await pause(opts.interval, signal);
      if (signal.aborted) break;
    }
  } finally {
    unbind();
  }
  const code = getSignalCode();
  if (code !== undefined) process.exitCode = code;
}

export function registerSteward(program: Command): void {
  program
    .command("steward <owner/repo>")
    .description(
      "Fix failing checks, conflicts and review comments on open PRs, and push the fixes",
    )
    .option("--pr <number>", "Look after this pull request only", (v) =>
      parsePositiveInt(v, "--pr", inputErr),
    )
    .option("--agent <name>", "Agent preset that writes the fixes", "claude")
    .option("--agent-cmd <spec>", "Inline agent command template or JSON spec")
    .option("--model <id>", "Agent model")
    .option("--watch", "Keep looking until interrupted", false)
    .option(
      "--interval <seconds>",
      "Seconds between looks with --watch",
      (v) => parsePositiveInt(v, "--interval", inputErr),
      120,
    )
    .option("--max-usd <amount>", "Start no new work after this run has spent this much", (v) =>
      parseNonNegativeNumber(v, "--max-usd", inputErr),
    )
    .option("--dry-run", "Show the work without changing anything on GitHub", false)
    .option("--output <format>", "Output format (text|ndjson)", "text")
    .action(runSteward);
}
