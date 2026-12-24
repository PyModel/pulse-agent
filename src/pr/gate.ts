// SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { InputError, decide, fetchPrState, verifyPr } from "./gate-engine.js";
import type { Gate, Target } from "./types.js";

const schema = z
  .object({
    pr: z.number().int(),
    head_sha: z.string().regex(/^[a-f0-9]{40}$/),
    verdict: z.enum(["0_HUMAN", "1_HUMAN", "2_HUMAN"]),
    verified_pr: z.literal(true),
    may_land: z.boolean(),
    blocked_by: z.array(z.string()),
    inline_reads: z.array(z.string()),
    waived: z.array(z.string()).length(0),
    session_approvals: z.array(z.string()).length(0),
  })
  .passthrough();

export function evaluateOfflineGate(raw: string) {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new InputError([`input: not JSON (${err instanceof Error ? err.message : String(err)})`]);
  }
  return decide(data);
}

// Validate and decide on the same in-memory bytes. Never let a file replacement change
// the repository, approval set or SHA between inspection and evaluation.
export async function checkGate(
  target: Target,
  head: string,
  path: string,
  signal: AbortSignal,
): Promise<Gate> {
  signal.throwIfAborted();
  const raw = readFileSync(resolve(path), "utf8");
  const data = JSON.parse(raw) as Record<string, unknown>;
  const decision = decide(data);
  if (data.repo !== target.repo || data.pr !== target.pr || data.head_sha !== head) {
    throw new Error("gate target mismatch");
  }
  const approvals = data.approvals as Array<{ via?: string; sha: string }>;
  if (approvals.some((a) => a.via === "session" || a.sha !== data.head_sha)) {
    throw new Error("unverified or stale approval");
  }
  if (decision.waived.length > 0) {
    throw new Error("waived signal");
  }
  const state = await fetchPrState(".", target.pr, signal, {
    ...process.env,
    GH_REPO: `github.com/${target.repo}`,
    GH_HOST: "github.com",
    GH_PROMPT_DISABLED: "1",
  });
  signal.throwIfAborted();
  if (state.isDraft !== false) {
    throw new Error("draft or missing draft evidence");
  }
  const verified = verifyPr(data, decision, state);
  const verdict = schema.parse(verified);
  if (
    verdict.head_sha !== head ||
    verdict.pr !== target.pr ||
    verdict.may_land !== (verdict.blocked_by.length === 0)
  ) {
    throw new Error("Inconsistent policy verdict");
  }
  return verdict;
}
