// SPDX-License-Identifier: MIT
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { redact, stripTerminalControl } from "../util.js";
import {
  checkName,
  completedCheck,
  count,
  identifier,
  mergeRequirements,
  oid,
  resolvedThreads,
  reviewDecision,
} from "./evidence.js";
import { capture, shepherd, shepherdWorker } from "./process.js";
import { type Snapshot, isValidGitHubHost, isValidGitHubRepo, resolveGitHubHost } from "./types.js";

export { isValidGitHubHost, isValidGitHubRepo, resolveGitHubHost };

const name = z
  .string()
  .min(1)
  .max(512)
  .refine((s) => !/\p{Cc}/u.test(s) && s.trim() === s);
const ids = z.array(z.object({ id: identifier })).optional();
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
  rateLimitKind: z.enum(["primary", "secondary"]).optional(),
  retryAfterSeconds: z.number().nonnegative().finite().optional(),
  resetAt: z.number().nonnegative().finite().optional(),
  code: z.string().max(128).optional(),
  message: z.string().max(1024).optional(),
});
const status = z.object({
  repo: name,
  pr: count,
  headSha: oid,
  baseBranch: name.optional(),
  observation: z
    .object({
      baseRefOid: oid.optional(),
      baseTipOid: oid.optional(),
      headRepoWithOwner: z.string().refine(isValidGitHubRepo).nullable(),
      approvalIds: z.array(identifier),
      resolvedThreads: resolvedThreads.optional(),
      latestReviewsIncomplete: z.boolean().optional(),
    })
    .optional(),
  baseBehindBy: count.optional(),
  trunkBehindBy: count.optional(),
  mergeQueue: z
    .object({
      checksIncomplete: z.boolean().optional(),
      inQueue: z.boolean().optional(),
      headChangeUnknown: z.boolean().optional(),
      headChangedSinceRequest: z.object({}).optional(),
    })
    .optional(),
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
  reviewDecision,
  blockingBotReviewInProgress: z.boolean(),
  mergeStatus: name,
  mergeStateStatus: name,
  fingerprintReused: z.boolean().optional(),
  transportUnavailable: z.array(z.unknown()).optional(),
  summary: z.object({ passing: count, inProgress: count, queued: count }),
  checks: z.array(completedCheck),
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
  mergeRequirements: mergeRequirements.optional(),
  triage: review.optional(),
  escalate: review.optional(),
});
type Status = z.infer<typeof status>;

export class ProviderRetry extends Error {
  constructor(
    readonly retryAfterMs: number,
    readonly rateLimited = false,
  ) {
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
    if (
      result.observation?.latestReviewsIncomplete ||
      new Set(result.observation?.approvalIds).size !== approvals.current ||
      result.observation?.approvalIds.length !== approvals.current
    )
      issues.push("Approval identities incomplete or inconsistent");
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

function checkSuppressed(
  result: Status,
  required: Set<string>,
  seen: Set<string>,
  inProgressNames: Set<string>,
  problems: string[],
) {
  for (const check of [...(result.ignoredNames ?? []), ...(result.skippedNames ?? [])]) {
    if (required.has(check)) problems.push(`Required check skipped, ignored or filtered: ${check}`);
  }
  for (const check of result.filteredNames ?? []) {
    if (required.has(check) && !seen.has(check) && !inProgressNames.has(check)) {
      problems.push(`Required check skipped, ignored or filtered: ${check}`);
    }
  }
}

function checkEvidence(result: Status, expectedChecks: readonly string[]) {
  const required = new Set([
    ...(result.mergeRequirements?.requiredStatusChecks?.contexts ?? []),
    ...(result.branchProtection?.requiredStatusCheckContexts ?? []),
  ]);
  const problems: string[] = [];

  if (result.branchProtection?.requiresStatusChecks && !required.size)
    problems.push("Required check list missing");
  for (const name of expectedChecks) required.add(name);
  const { seen, failures } = completedChecks(result, problems);
  const inProgressNames = new Set((result.inProgressChecks ?? []).map((c) => c.name));
  checkSuppressed(result, required, seen, inProgressNames, problems);
  const missing = Array.from(required).filter((n) => !seen.has(n));
  if (failures.length && result.summary.passing !== result.checks.length - failures.length) {
    problems.push("Contradictory check totals");
  }
  const repeated = failures.some(
    (n) => inProgressNames.has(n) || result.unreportedRequiredChecks?.includes(n),
  );
  return { problems, failures, missing, required: [...required].sort(), repeated };
}

function checkIdentityProblem(check: Status["checks"][number], head: string) {
  if (check.scope || (check.commitOid && check.commitOid !== head))
    return `Not a head check: ${check.name}`;
  if (check.conclusion === "SUCCESS" && !check.checkRunId && !check.statusContextId)
    return `Missing check identity: ${check.name}`;
  return undefined;
}

function completedChecks(result: Status, problems: string[]) {
  const seen = new Set<string>();
  const failures: string[] = [];
  for (const check of result.checks) {
    const problem = checkIdentityProblem(check, result.headSha);
    if (problem) problems.push(problem);
    if (seen.has(check.name)) problems.push(`Ambiguous check: ${check.name}`);
    seen.add(check.name);
    if (check.conclusion === "SUCCESS") continue;
    if (check.conclusion === "FAILURE" && check.runId) failures.push(check.name);
    else problems.push(`${check.name} ${check.conclusion}`);
  }
  return { seen, failures };
}

function snapshotData(result: Status, required: string[]) {
  const observation = result.observation;
  const target =
    result.baseBranch && observation?.baseTipOid && observation.baseRefOid
      ? {
          baseBranch: result.baseBranch,
          baseRefOid: observation.baseRefOid,
          baseTipOid: observation.baseTipOid,
          headRepo: observation.headRepoWithOwner?.toLowerCase() ?? null,
        }
      : undefined;
  const evidence = {
    checks: [...result.checks].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    required,
    approvalIds: [...(observation?.approvalIds ?? [])].sort(),
    ...(observation?.resolvedThreads && { resolvedThreads: observation.resolvedThreads }),
    requirements: result.mergeRequirements,
    reviewDecision: result.reviewDecision,
  };
  return { head: result.headSha, draft: result.isDraft, target, evidence };
}

function checkTarget(result: Status, base: Pick<Snapshot, "target">, problems: string[]) {
  if (!base.target) problems.push("Missing base branch or commit evidence");
  if (result.isDraft) problems.push("PR is a draft");
  if (result.baseBehindBy || result.trunkBehindBy) problems.push("Branch behind base or trunk");
  if (
    result.mergeQueue?.checksIncomplete ||
    result.mergeQueue?.headChangeUnknown ||
    result.mergeQueue?.headChangedSinceRequest
  )
    problems.push("Incomplete or stale merge queue evidence");
  if (result.mergeQueue?.inQueue || result.mergeRequirements?.mergeQueue?.inQueue)
    problems.push("PR is in the merge queue");
  if (result.mergeStateStatus === "DIRTY") problems.push("Merge conflicts");
  if (result.action === "escalate" || result.mergeStatus === "CONFLICTS")
    problems.push(`Shepherd ${result.action}, merge state ${result.mergeStatus}`);
}

function classify(result: Status, expectedChecks: readonly string[]): Snapshot {
  const { problems, failures, missing, required, repeated } = checkEvidence(result, expectedChecks);
  const base = snapshotData(result, required);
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

  checkTarget(result, base, problems);
  const reviews = reviewReasons(result);
  if (problems.length) return report("blocked", [...problems, ...reviews]);
  if (failures.length && result.status === "FAILING") {
    if (repeated || result.action === "wait")
      return report("pending", ["Waiting for the current check run", ...reviews]);
    if (result.action !== "triage")
      return report("blocked", ["Failure is not actionable on this PR", ...reviews]);
    return report("failed", [...failures.map((n) => `Failed check: ${n}`), ...reviews], failures);
  }
  const pending = waitReasons(
    result,
    reviews,
    missing.filter((n) => expectedChecks.includes(n)),
  );
  if (pending) return report("pending", pending);
  const blockers = [...readinessProblems(result, missing, failures), ...reviews];
  if (blockers.length) return report("blocked", blockers);
  const snapshot = report("green", []);
  if (result.remainingSeconds) snapshot.readyDelayMs = Math.ceil(1000 * result.remainingSeconds);
  return snapshot;
}

function waitReasons(result: Status, reviews: string[], expectedMissing: string[]) {
  const unreported = new Set([...(result.unreportedRequiredChecks ?? []), ...expectedMissing]);
  if (
    result.summary.queued ||
    result.summary.inProgress ||
    result.inProgressChecks?.length ||
    result.blockingBotReviewInProgress ||
    unreported.size ||
    ["PENDING", "IN_PROGRESS", "UNKNOWN"].includes(result.status) ||
    result.action === "wait"
  ) {
    return [
      `Shepherd ${result.status}, queued ${result.summary.queued}, running ${result.summary.inProgress}`,
      ...[...unreported].map((n) => `Unreported: ${n}`),
      ...(result.inProgressChecks ?? []).map((c) => `${c.name} ${c.status}`),
      ...reviews,
    ];
  }
  return undefined;
}

function readinessProblems(result: Status, missing: string[], failures: string[]) {
  const problems: string[] = [];
  if (missing.length) problems.push(`Required checks without results: ${missing.join(", ")}`);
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

function throwProviderError(error: z.infer<typeof providerError>): never {
  const { errorCode, retryAfterSeconds, resetAt, rateLimitKind, code, message } = error;
  if (errorCode === 75) {
    const delay = Math.max((retryAfterSeconds ?? 0) * 1000, (resetAt ?? 0) * 1000 - Date.now());
    const limited =
      rateLimitKind !== undefined || retryAfterSeconds !== undefined || resetAt !== undefined;
    throw new ProviderRetry(limited && delay === 0 ? 60_000 : delay, limited);
  }
  if (errorCode === 77) throw new Error("GitHub authorization failed");
  const detail = [code, message]
    .filter((part): part is string => Boolean(part))
    .map((part) => redact(stripTerminalControl(part)).replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(": ");
  throw new Error(`Shepherd read failed (code ${errorCode})${detail ? `: ${detail}` : ""}`);
}

export async function observe(
  repo: string,
  pr: number,
  signal: AbortSignal,
  expectedChecks: readonly string[] = [],
): Promise<Snapshot> {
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
  if (error.success) throwProviderError(error.data);
  const result = status.safeParse(value);
  if (!result.success)
    throw new Error(`Invalid Shepherd data at ${result.error.issues[0]?.path.join(".")}`);
  if (!matchesExpectedRepo(result.data.repo, repo, host) || result.data.pr !== pr)
    throw new Error("Shepherd returned a different repository or PR");
  return classify(result.data, expectedChecks);
}
