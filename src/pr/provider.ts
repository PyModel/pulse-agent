// SPDX-License-Identifier: MIT
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { redact, stripTerminalControl } from "../util.js";
import { capture, shepherd, shepherdWorker } from "./process.js";
import { type Snapshot, isValidGitHubHost, isValidGitHubRepo, resolveGitHubHost } from "./types.js";

export { isValidGitHubHost, isValidGitHubRepo, resolveGitHubHost };

const count = z.number().int().nonnegative().safe();
const oid = z.string().regex(/^[0-9a-f]{40}$/);
const name = z
  .string()
  .min(1)
  .max(512)
  .refine((s) => !/\p{Cc}/u.test(s) && s.trim() === s);
const checkName = z
  .string()
  .min(1)
  .max(512)
  .refine((s) => !/\p{Cc}/u.test(s) && s.trim().length > 0);
const ids = z.array(z.object({ id: z.string().regex(/^[a-zA-Z0-9_=-]+$/) })).optional();
const review = z.object({
  threads: ids,
  resolutionOnlyThreads: ids,
  actionableComments: ids,
  changesRequestedReviews: ids,
  unresolvedThreads: ids,
  ambiguousComments: ids,
  firstLookThreads: ids,
  firstLookSummaries: ids,
  triggers: z.array(name).optional(),
});
const providerError = z.object({
  errorCode: count,
  retryAfterSeconds: z.number().nonnegative().finite().optional(),
  resetAt: z.number().nonnegative().finite().optional(),
  code: z.string().max(128).optional(),
  message: z.string().max(1024).optional(),
});
const status = z.object({
  repo: name,
  pr: count,
  headSha: oid,
  state: z.enum(["OPEN", "CLOSED", "MERGED", "UNKNOWN"]),
  isDraft: z.boolean(),
  status: z.enum([
    "MERGED",
    "CLOSED",
    "READY",
    "FAILING",
    "PENDING",
    "IN_PROGRESS",
    "UNRESOLVED_COMMENTS",
    "UNKNOWN",
  ]),
  action: z.enum(["ready", "wait", "triage", "mark_ready", "merge", "cancel", "escalate"]),
  reason: name.optional(),
  remainingSeconds: z.number().nonnegative().finite().optional(),
  reviewDecision: z.enum(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"]).nullable(),
  blockingBotReviewInProgress: z.boolean(),
  mergeStatus: name,
  mergeStateStatus: name,
  fingerprintReused: z.boolean().optional(),
  transportUnavailable: z.array(z.unknown()).optional(),
  summary: z.object({ passing: count, inProgress: count, queued: count }),
  checks: z.array(
    z.object({
      name: checkName,
      runId: z.string().nullable().optional(),
      scope: z.literal("merge_group").optional(),
      commitOid: oid.optional(),
      conclusion: z.enum([
        "SUCCESS",
        "FAILURE",
        "TIMED_OUT",
        "SKIPPED",
        "STALE",
        "CANCELLED",
        "ACTION_REQUIRED",
        "NEUTRAL",
        "STARTUP_FAILURE",
      ]),
    }),
  ),
  inProgressChecks: z.array(z.object({ name: checkName, status: name })).optional(),
  unreportedRequiredChecks: z.array(checkName).optional(),
  ignoredNames: z.array(checkName).optional(),
  skippedNames: z.array(checkName).optional(),
  filteredNames: z.array(checkName).optional(),
  branchProtection: z
    .object({
      requiresStatusChecks: z.boolean(),
      requiredStatusCheckContexts: z.array(checkName),
    })
    .nullable(),
  mergeRequirements: z
    .object({
      approvals: z.object({ current: count, requiredCount: count.optional() }),
      conversationsResolved: z.object({
        resolved: z.boolean().optional(),
        unresolvedCount: count.optional(),
      }),
      requiredStatusChecks: z.object({ contexts: z.array(checkName) }).optional(),
      branchUpToDate: z.object({ current: z.boolean() }).optional(),
    })
    .optional(),
  triage: review.optional(),
  escalate: review.optional(),
});
type Status = z.infer<typeof status>;

export class ProviderRetry extends Error {
  constructor(readonly retryAfterMs: number) {
    super("Temporary GitHub error or quota limit");
  }
}

function matchesExpectedRepo(returnedRepo: string, expectedRepo: string, host: string): boolean {
  const parts = returnedRepo.split("/");
  if (parts.length === 2) {
    return (
      isValidGitHubRepo(returnedRepo) && returnedRepo.toLowerCase() === expectedRepo.toLowerCase()
    );
  }
  if (parts.length === 3) {
    const [returnedHost, owner, namePart] = parts;
    const repoSlug = `${owner}/${namePart}`;
    return (
      returnedHost !== undefined &&
      isValidGitHubHost(returnedHost) &&
      returnedHost.toLowerCase() === host.toLowerCase() &&
      isValidGitHubRepo(repoSlug) &&
      repoSlug.toLowerCase() === expectedRepo.toLowerCase()
    );
  }
  return false;
}

function reviewReasons(result: Status): string[] {
  const issues: string[] = [];
  const rules = result.mergeRequirements;
  if (!rules) issues.push("Merge requirements unavailable");
  else {
    const { approvals, conversationsResolved } = rules;
    if (approvals.requiredCount === undefined || approvals.current < approvals.requiredCount)
      issues.push("Required approvals incomplete");
    if (!conversationsResolved.resolved || conversationsResolved.unresolvedCount !== 0)
      issues.push("Review conversations unresolved or unknown");
    if (rules.branchUpToDate?.current === false) issues.push("Branch behind base");
  }
  if (result.reviewDecision && result.reviewDecision !== "APPROVED")
    issues.push(`Review ${result.reviewDecision}`);
  return [...issues, ...reviewItems(result.triage), ...reviewItems(result.escalate)];
}

function reviewItems(details: Status["triage"]): string[] {
  const issues: string[] = [];
  if (details) {
    for (const [key, items] of Object.entries(details)) {
      for (const item of items ?? [])
        issues.push(`${key} ${typeof item === "string" ? item : item.id}`);
    }
  }
  return issues;
}

function checkEvidence(result: Status) {
  const required = new Set([
    ...(result.mergeRequirements?.requiredStatusChecks?.contexts ?? []),
    ...(result.branchProtection?.requiredStatusCheckContexts ?? []),
  ]);
  const problems: string[] = [];

  if (result.branchProtection?.requiresStatusChecks && !required.size)
    problems.push("Required check list missing");
  const { seen, failures } = completedChecks(result, problems);
  const inProgressNames = new Set((result.inProgressChecks ?? []).map((c) => c.name));
  for (const check of [...(result.ignoredNames ?? []), ...(result.skippedNames ?? [])]) {
    if (required.has(check)) problems.push(`Required check skipped, ignored or filtered: ${check}`);
  }
  for (const check of result.filteredNames ?? []) {
    if (required.has(check) && !seen.has(check) && !inProgressNames.has(check)) {
      problems.push(`Required check skipped, ignored or filtered: ${check}`);
    }
  }
  const missing = Array.from(required).filter((n) => !seen.has(n));
  return { problems, failures, missing };
}

function completedChecks(result: Status, problems: string[]) {
  const seen = new Set<string>();
  const failures: string[] = [];
  for (const check of result.checks) {
    if (check.scope || (check.commitOid && check.commitOid !== result.headSha))
      problems.push(`Not a head check: ${check.name}`);
    if (seen.has(check.name)) problems.push(`Ambiguous check: ${check.name}`);
    seen.add(check.name);
    if (check.conclusion === "SUCCESS") continue;
    if (check.conclusion === "FAILURE" && check.runId && /^\d+$/.test(check.runId))
      failures.push(check.name);
    else problems.push(`${check.name} ${check.conclusion}`);
  }
  return { seen, failures };
}

function classify(result: Status): Snapshot {
  const base = { head: result.headSha, draft: result.isDraft };
  function report(
    state: Snapshot["state"],
    reasons: string[],
    failedChecks: string[] = [],
  ): Snapshot {
    return { ...base, state, reasons, failedChecks };
  }
  if (result.state !== "OPEN") return report("blocked", [`PR ${result.state}`]);
  if (result.transportUnavailable?.length || result.fingerprintReused)
    return report("blocked", ["Incomplete or reused provider evidence"]);

  const { problems, failures, missing } = checkEvidence(result);
  const reviews = reviewReasons(result);
  if (result.action === "escalate" || result.mergeStatus === "CONFLICTS")
    problems.push(`Shepherd ${result.action}, merge state ${result.mergeStatus}`);
  if (problems.length) return report("blocked", [...problems, ...reviews]);
  if (failures.length && result.status === "FAILING") {
    return report("failed", [...failures.map((n) => `Failed check: ${n}`), ...reviews], failures);
  }
  const pending = waitReasons(result, reviews);
  if (pending) return report("pending", pending);
  const blockers = [...readinessProblems(result, missing, failures), ...reviews];
  if (blockers.length) return report("blocked", blockers);
  const snapshot = report("green", []);
  if (result.remainingSeconds) snapshot.readyDelayMs = Math.ceil(1000 * result.remainingSeconds);
  return snapshot;
}

function waitReasons(result: Status, reviews: string[]) {
  if (
    result.summary.queued ||
    result.summary.inProgress ||
    result.inProgressChecks?.length ||
    result.blockingBotReviewInProgress ||
    result.unreportedRequiredChecks?.length ||
    ["PENDING", "IN_PROGRESS", "UNKNOWN"].includes(result.status) ||
    result.action === "wait"
  ) {
    return [
      `Shepherd ${result.status}, queued ${result.summary.queued}, running ${result.summary.inProgress}`,
      ...(result.unreportedRequiredChecks ?? []).map((n) => `Unreported: ${n}`),
      ...(result.inProgressChecks ?? []).map((c) => `${c.name} ${c.status}`),
      ...reviews,
    ];
  }
  return undefined;
}

function readinessProblems(result: Status, missing: string[], failures: string[]) {
  const problems: string[] = [];
  if (missing.length) problems.push(`Required checks without results: ${missing.join(", ")}`);
  if (result.isDraft) problems.push("PR is a draft");
  if (!result.checks.length || failures.length || result.summary.passing !== result.checks.length)
    problems.push("Missing or contradictory check evidence");
  if (
    result.status !== "READY" ||
    result.mergeStatus !== "CLEAN" ||
    result.mergeStateStatus !== "CLEAN"
  )
    problems.push(
      `Shepherd ${result.status}, merge state ${result.mergeStatus}/${result.mergeStateStatus}`,
    );
  const elapsed =
    result.action === "cancel" &&
    result.reason === "ready-delay-elapsed" &&
    !result.remainingSeconds;
  const countdown = result.action === "ready" && result.remainingSeconds;
  if (!elapsed && !countdown) problems.push(`Shepherd action: ${result.action}`);
  return problems;
}

export async function observe(repo: string, pr: number, signal: AbortSignal): Promise<Snapshot> {
  if (!isValidGitHubRepo(repo) || !Number.isSafeInteger(pr) || pr < 1)
    throw new Error("Invalid repository or pull request number");
  const host = resolveGitHubHost(process.env);
  signal.throwIfAborted();
  const api = pathToFileURL(join(dirname(shepherd), "api.mjs")).href;
  const raw = await capture("node", [shepherdWorker, api, `${repo}#${pr}`], signal, {
    ...process.env,
    GH_HOST: host,
    GH_PROMPT_DISABLED: "1",
  });
  signal.throwIfAborted();
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("Invalid Shepherd response");
  }
  const error = providerError.safeParse(value);
  if (error.success) {
    const { errorCode, retryAfterSeconds, resetAt, code, message } = error.data;
    if (errorCode === 75)
      throw new ProviderRetry(
        Math.max((retryAfterSeconds ?? 0) * 1000, (resetAt ?? 0) * 1000 - Date.now()),
      );
    if (errorCode === 77) throw new Error("GitHub authorization failed");
    const detail = [code, message]
      .filter((part): part is string => Boolean(part))
      .map((part) => redact(stripTerminalControl(part)).replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join(": ");
    throw new Error(`Shepherd read failed (code ${errorCode})${detail ? `: ${detail}` : ""}`);
  }
  const result = status.safeParse(value);
  if (!result.success)
    throw new Error(`Invalid Shepherd data at ${result.error.issues[0]?.path.join(".")}`);
  if (!matchesExpectedRepo(result.data.repo, repo, host) || result.data.pr !== pr)
    throw new Error("Shepherd returned a different repository or PR");
  return classify(result.data);
}
