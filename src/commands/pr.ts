import type { Command } from "commander";
import { ClaudeCodeDriver } from "../drivers/claude-code.js";
import { CodexDriver } from "../drivers/codex.js";
import { checkGate } from "../pr/gate.js";
import { capture, gateScript, waitForEvent } from "../pr/process.js";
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
      JSON.stringify({
        status: "error",
        message: error instanceof Error ? error.message : "Unexpected error",
      }),
    );
    if (!controller.signal.aborted) process.exitCode = 2;
  } finally {
    for (const remove of handlers) remove();
  }
}

function repairDriver(opts: { fix?: string; check?: string; files?: string[]; job?: string }) {
  const driver =
    opts.fix === "codex"
      ? new CodexDriver()
      : opts.fix === "claude"
        ? new ClaudeCodeDriver()
        : null;
  if (opts.fix || opts.check || opts.job || opts.files) {
    if (!driver || !opts.check || !opts.job || !opts.files?.length)
      throw new Error(
        "Repair requires --fix codex|claude --check NAME --job FILE:ID --files PATH...",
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
export function registerPr(program: Command) {
  program
    .command("gate <input>")
    .description("Evaluate local Autonomous PR evidence (offline only)")
    .action((input: string) =>
      supervised(async (signal) => {
        const result = JSON.parse(
          await capture("python3", ["-I", "-B", gateScript, "decide", "--input", input], signal),
        );
        console.log(JSON.stringify(result));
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
      "Repair a reproduced failure in a trusted clean checkout (claude or codex)",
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
        console.log(JSON.stringify({ repo, pr, ...result }));
        return result.status === "ready" ? 0 : 1;
      }),
    );
}
