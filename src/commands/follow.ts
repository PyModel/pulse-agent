// SPDX-License-Identifier: MIT
import type { Command } from "commander";
import { z } from "zod";
import { createDriver, isBuiltinAgent } from "../drivers/registry.js";
import { collectGate } from "../follow/gate.js";
import { guard, postMerge, readHead } from "../follow/github.js";
import { openJournal } from "../follow/journal.js";
import { land, inspectLanding } from "../follow/landing.js";
import { follow } from "../follow/loop.js";
import { loadPlan } from "../follow/plan.js";
import { fixAndPush } from "../follow/repair.js";
import { createShepherdSession, waitForEvent } from "../pr/process.js";
import { observe } from "../pr/provider.js";
import { resolveGitHubHost } from "../pr/types.js";
import { redact } from "../util.js";
import { bindSignalAbort, parsePositiveInt } from "./cli-util.js";

const flags = z
  .object({
    plan: z.string(),
    expectHead: z.string(),
    push: z.string().refine(isBuiltinAgent).optional(),
    merge: z.enum(["merge", "squash", "rebase", "queue"]).optional(),
    wait: z.number().int().positive().max(86400),
    subscription: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional(),
    output: z.enum(["json", "ndjson"]),
  })
  .strict();

async function run(repo: string, number: string, raw: unknown) {
  const opts = flags.parse(raw);
  if (resolveGitHubHost() !== "github.com") throw new Error("Follow requires github.com");
  const { plan, identity, assertCurrent } = loadPlan(opts.plan);
  if (plan.repo !== repo || String(plan.pr) !== number || opts.expectHead !== plan.head)
    throw new Error("Follow plan must match repository, PR and original head");
  const driver = opts.push
    ? createDriver(opts.push, null, undefined, { trustRepoAgents: false })
    : null;
  if (opts.push && (!driver || !plan.checks.some((c) => c.repair)))
    throw new Error("Push requires a trusted built-in driver and repair mapping");
  const controller = new AbortController();
  const { unbind, getSignalCode } = bindSignalAbort(controller);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(opts.wait * 1000)]);
  const print = (record: object) =>
    console.log(JSON.stringify({ schema_version: 1, repo, pr: plan.pr, ...record }));
  const session = createShepherdSession(import.meta.resolve("#engine"), {
    ...process.env,
    GH_HOST: "github.com",
    GH_PROMPT_DISABLED: "1",
  });
  try {
    const journal = openJournal(plan, identity, signal, assertCurrent);
    try {
      const result = await follow(
        {
          plan,
          method: opts.merge,
          state: journal.current,
          save: journal.save,
          assertCurrent: journal.assertCurrent,
          signal: journal.signal,
          waitSeconds: opts.wait,
        },
        {
          observe: (stop) =>
            observe(repo, plan.pr, stop, {
              session,
              requiredChecks: plan.checks.map((c) => c.name),
            }),
          event: opts.subscription
            ? (ms, stop) => waitForEvent(opts.subscription!, ms, stop)
            : undefined,
          guard: (snap, stop, failed) => guard(plan, snap, stop, failed),
          gate: (snap, stop) => collectGate(plan, snap, stop),
          readHead: (stop) => readHead(plan, stop),
          fix: driver
            ? async (snap, check, stop, revalidate, beforePush) => {
                const repair = plan.checks.find((c) => c.name === check)?.repair;
                if (!repair) throw new Error("No authorized repair mapping");
                return fixAndPush(
                  snap,
                  {
                    repo,
                    pr: plan.pr,
                    branch: plan.branch,
                    check,
                    driver,
                    verify: plan.verify,
                    ...repair,
                  },
                  stop,
                  revalidate,
                  beforePush,
                );
              }
            : undefined,
          land,
          inspect: inspectLanding,
          postMerge: (sha, stop) => postMerge(plan, sha, stop),
          progress: (status, head, rounds, reasons) => {
            if (opts.output === "ndjson")
              print({ status, head, rounds, reasons: reasons?.map((r) => redact(r)) });
          },
        },
      );
      print(result);
      process.exitCode = ["merged", "ready"].includes(result.status) ? 0 : 1;
    } catch (error) {
      const { head, rounds, merged, pending } = journal.current;
      print({
        status: signal.aborted ? "interrupted" : "blocked",
        head,
        rounds,
        merged: merged?.sha,
        pending: pending?.action,
        detail: redact(error instanceof Error ? error.message : "Follow failed"),
      });
      process.exitCode = getSignalCode() ?? 1;
    } finally {
      journal.close();
    }
  } finally {
    session.close();
    unbind();
  }
}

export function registerFollow(program: Command) {
  program
    .command("follow <repository> <number>")
    .description("Follow one trusted PR through CI, verified repairs and authorized landing")
    .requiredOption("--plan <path>", "Absolute path to trusted local JSON plan")
    .requiredOption("--expect-head <sha>", "Original approved PR head, also used to resume")
    .option(
      "--push <agent>",
      "Authorize verified repairs and normal pushes with this built-in agent",
    )
    .option("--merge <method>", "Authorize squash, merge, rebase or queue once ready")
    .option("--subscription <id>", "Existing GitHub event subscription")
    .option(
      "--wait <seconds>",
      "Overall deadline (1–86400)",
      (v) => parsePositiveInt(v, "--wait", (msg) => new Error(msg)),
      1800,
    )
    .option("--output <format>", "json or ndjson", "json")
    .action(run);
}
