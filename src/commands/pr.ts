// SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import type { Command } from "commander";
import { ConfigError, loadConfig } from "../core/config.js";
import {
  ErrorOutputSchema,
  GateVerdictOutputSchema,
  PROTOCOL_SCHEMA_VERSION,
  PrOutputSchema,
  formatValidatedJson,
} from "../core/protocol.js";
import { createDriver, listConfiguredAgents } from "../drivers/registry.js";
import { InputError } from "../pr/gate-engine.js";
import { checkGate, evaluateOfflineGate } from "../pr/gate.js";
import { waitForEvent } from "../pr/process.js";
import { observe } from "../pr/provider.js";
import { repair } from "../pr/repair.js";
import { steward } from "../pr/steward.js";

async function supervised(work: (signal: AbortSignal) => Promise<number>) {
  const controller = new AbortController();
  const handlers = (
    [
      ["SIGINT", 130],
      ["SIGTERM", 143],
      ["SIGHUP", 129],
    ] as const
  ).map(([sig, code]) => {
    const abort = () => {
      process.exitCode = code;
      controller.abort(new Error(sig));
    };
    process.on(sig, abort);
    return () => process.off(sig, abort);
  });
  try {
    const code = await work(controller.signal);
    if (!controller.signal.aborted) process.exitCode = code;
  } catch (error) {
    console.error(
      formatValidatedJson(ErrorOutputSchema, {
        schema_version: PROTOCOL_SCHEMA_VERSION,
        status: "error",
        message: error instanceof Error ? error.message : "Unexpected error",
      }),
    );
    if (!controller.signal.aborted) process.exitCode = 2;
  } finally {
    for (const remove of handlers) remove();
  }
}

function loadConfigOptional() {
  try {
    return loadConfig(process.cwd());
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    return null;
  }
}

function repairDriver(opts: {
  fix?: string;
  agentCmd?: string;
  check?: string;
  files?: string[];
  job?: string;
}) {
  const hasRepairFlag = Boolean(
    opts.fix || opts.agentCmd || opts.check || opts.job || opts.files?.length,
  );
  if (!hasRepairFlag) return null;
  const config = loadConfigOptional();
  const agentName = opts.fix || (opts.agentCmd ? "custom" : "");
  const driver = agentName ? createDriver(agentName, config, opts.agentCmd) : null;
  if (!driver || !opts.check || !opts.job || !opts.files?.length) {
    throw new Error(
      `Repair requires --fix <agent> (${listConfiguredAgents(config).join("|")} or --agent-cmd) --check NAME --job FILE:ID --files PATH...`,
    );
  }
  return driver;
}

function parseTarget(repo: string, number: string) {
  const pr = Number(number);
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_.-]+$/.test(repo) ||
    !/^\d+$/.test(number) ||
    !Number.isSafeInteger(pr) ||
    pr < 1
  )
    throw new Error("Expected owner/repo and positive PR number");
  return pr;
}

function validateSubscription(opts: { subscription?: string; wait: number }) {
  if (
    opts.subscription !== undefined &&
    (!opts.wait || !/^[a-zA-Z0-9_-]+$/.test(opts.subscription))
  )
    throw new Error("An existing subscription ID and --wait are required");
}

function readGateInput(input: string): string {
  try {
    return input === "-" ? readFileSync(0, "utf8") : readFileSync(input, "utf8");
  } catch (err) {
    throw new InputError([`input: ${err instanceof Error ? err.message : String(err)}`]);
  }
}

export function registerPr(program: Command) {
  program
    .command("gate <input>")
    .description("Evaluate local Autonomous PR evidence (offline only; pass - for stdin)")
    .action((input: string) =>
      supervised(async () => {
        const result = evaluateOfflineGate(readGateInput(input));
        console.log(
          formatValidatedJson(
            GateVerdictOutputSchema,
            { schema_version: PROTOCOL_SCHEMA_VERSION, ...result },
            false,
          ),
        );
        return result.may_land === true ? 0 : 1;
      }),
    );
  program
    .command("pr <repository> <number>")
    .description(
      "Observe GitHub checks, verify policy, or reproduce and fix a specific check locally",
    )
    .option("--wait <seconds>", "Bound the CI wait including final confirmation", Number, 0)
    .option("--subscription <id>", "Wake bounded waits from an existing gh event subscription")
    .option("--gate <path>", "Trusted policy evidence JSON for this repository and head")
    .option(
      "--fix <agent>",
      "Repair a reproduced failure in a trusted clean checkout (preset, .pulse.yml agent, or custom with --agent-cmd)",
    )
    .option(
      "--agent-cmd <spec>",
      "Inline CLI agent command template or JSON spec (e.g. 'my-agent --fix {prompt}')",
    )
    .option("--check <name>", "Exact remote check name")
    .option("--job <workflow:job>", "Trusted workflow filename and exact job id")
    .option("--files <paths...>", "Allowed tracked source paths for the local edit")
    .action((repo: string, number: string, opts) =>
      supervised(async (signal) => {
        const pr = parseTarget(repo, number);
        const driver = repairDriver(opts);
        validateSubscription(opts);
        const result = await steward(
          {
            event: opts.subscription
              ? (ms, s) => waitForEvent(opts.subscription, ms, s)
              : undefined,
            observe: (s) => observe(repo, pr, s),
            gate: opts.gate ? (head, s) => checkGate({ repo, pr }, head, opts.gate, s) : undefined,
            repair: driver
              ? (snapshot, s) =>
                  repair(
                    snapshot,
                    { repo, driver, check: opts.check, job: opts.job, files: opts.files },
                    s,
                  )
              : undefined,
          },
          opts.wait,
          signal,
        );
        console.log(
          formatValidatedJson(PrOutputSchema, {
            schema_version: PROTOCOL_SCHEMA_VERSION,
            repo,
            pr,
            ...result,
          }),
        );
        return result.status === "ready" ? 0 : 1;
      }),
    );
}
