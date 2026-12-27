// SPDX-License-Identifier: MIT
import { resolve } from "node:path";
import {
  DEFAULT_MAX_TEXT_BYTES,
  readBoundedFile,
  readContainedRepoFile,
} from "../core/fs-guard.js";
import { liveGateSchema } from "./evidence.js";
import { InputError, decide, fetchPrState, verifyPr } from "./gate-engine.js";
import { type Gate, type Target, resolveGitHubHost } from "./types.js";

export interface CheckGateOptions {
  root?: string;
  host?: string;
}

export function evaluateOfflineGate(raw: string) {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new InputError(["input: not JSON"]);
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
  options?: CheckGateOptions,
): Promise<Gate> {
  signal.throwIfAborted();
  const raw = options?.root
    ? readContainedRepoFile(options.root, path, DEFAULT_MAX_TEXT_BYTES)
    : readBoundedFile(resolve(path), DEFAULT_MAX_TEXT_BYTES);
  return checkLiveInput(target, head, raw, signal, options);
}

export async function checkLiveInput(
  target: Target,
  head: string,
  raw: string,
  signal: AbortSignal,
  options?: CheckGateOptions,
): Promise<Gate> {
  signal.throwIfAborted();
  let data: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new InputError(["input: must be a JSON object"]);
    }
    data = parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof InputError) throw err;
    throw new InputError(["input: not JSON"]);
  }
  const decision = decide(data);
  if (
    typeof data.repo !== "string" ||
    data.repo.toLowerCase() !== target.repo.toLowerCase() ||
    data.pr !== target.pr ||
    data.head_sha !== head
  ) {
    throw new Error("gate target mismatch");
  }
  const approvals = data.approvals as Array<{ via?: string; sha: string }>;
  if (approvals.some((a) => a.via === "session" || a.sha !== data.head_sha)) {
    throw new Error("unverified or stale approval");
  }
  if (decision.waived.length > 0) {
    throw new Error("waived signal");
  }
  const host = options?.host ?? resolveGitHubHost();
  const state = await fetchPrState(options?.root ?? ".", target.pr, signal, {
    ...process.env,
    GH_REPO: `${host}/${target.repo}`,
    GH_HOST: host,
    GH_PROMPT_DISABLED: "1",
  });
  signal.throwIfAborted();
  if (state.isDraft !== false) {
    throw new Error("draft or missing draft evidence");
  }
  const verified = verifyPr(data, decision, state);
  const verdict = liveGateSchema.parse(verified);
  if (
    verdict.head_sha !== head ||
    verdict.pr !== target.pr ||
    verdict.may_land !== (verdict.blocked_by.length === 0)
  ) {
    throw new Error("Inconsistent policy verdict");
  }
  return verdict;
}
