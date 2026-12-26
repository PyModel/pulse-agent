// SPDX-License-Identifier: MIT
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { PROTOCOL_SCHEMA_VERSION, PrOutputSchema } from "../core/protocol.js";
import { checkName, requireRepairEvidence, revalidateFailure } from "./evidence.js";
import { checkGate } from "./gate.js";
import { createShepherdSession, waitForEvent } from "./process.js";
import { observe } from "./provider.js";
import { type RepairPlan, repair } from "./repair.js";
import { steward } from "./steward.js";
import { type StewardProgressEvent, type Target, resolveGitHubHost } from "./types.js";

interface MonitorRequest extends Target {
  expectedHead?: string;
  requiredChecks?: readonly string[];
  waitSeconds?: number;
  gate?: { filePath: string; root?: string | null };
  subscription?: string;
  repair?: Pick<RepairPlan, "check" | "driver" | "job" | "files" | "repoRoot">;
  onEvent?: (event: StewardProgressEvent) => void;
}

export async function monitorPr(request: MonitorRequest, signal: AbortSignal) {
  const { repo, pr, gate, subscription, repair: plan, waitSeconds = 0 } = request;
  const host = resolveGitHubHost();
  if (subscription !== undefined) {
    if (!waitSeconds || !/^[a-zA-Z0-9_-]+$/.test(subscription))
      throw new Error("An existing subscription ID and --wait are required");
    if (host !== "github.com") throw new Error("GitHub event subscriptions require github.com");
  }

  const required = new Set(request.requiredChecks);
  if (plan) required.add(plan.check);
  for (const name of required) {
    if (!checkName.safeParse(name).success)
      throw new Error("Expected a nonempty check name without control characters");
  }

  // Keep a persistent warm Shepherd worker across multi-tick waits to eliminate per-tick
  // Node boot and engine import overhead while preserving read-only per-tick freshness.
  const session =
    waitSeconds > 0
      ? createShepherdSession(
          pathToFileURL(createRequire(import.meta.url).resolve("pulse-agent/engine")).href,
          { ...process.env, GH_HOST: host, GH_PROMPT_DISABLED: "1" },
        )
      : undefined;

  const policy = { host, requiredChecks: [...required], session };
  const read = (stop: AbortSignal) => observe(repo, pr, stop, policy);
  try {
    const result = await steward(
      {
        observe: read,
        event: subscription ? (ms, stop) => waitForEvent(subscription, ms, stop, host) : undefined,
        gate: gate
          ? (head, stop) =>
              checkGate({ repo, pr }, head, gate.filePath, stop, {
                root: gate.root ?? undefined,
                host,
              })
          : undefined,
        repair: plan && {
          check: plan.check,
          run(snapshot, stop) {
            requireRepairEvidence(snapshot, repo, plan.check);
            return repair(
              snapshot,
              {
                ...plan,
                repo,
                host,
                beforeFix: async (active) =>
                  revalidateFailure(snapshot, await read(active), plan.check),
              },
              stop,
            );
          },
        },
      },
      waitSeconds,
      signal,
      { expectedHead: request.expectedHead, onEvent: request.onEvent },
    );
    return PrOutputSchema.parse({ schema_version: PROTOCOL_SCHEMA_VERSION, repo, pr, ...result });
  } finally {
    session?.close();
  }
}
