// SPDX-License-Identifier: MIT
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { Snapshot } from "./types.js";

export const oid = z.string().regex(/^[0-9a-f]{40}$/);
export const liveGateSchema = z
  .object({
    pr: z.number().int(),
    head_sha: oid,
    verdict: z.enum(["0_HUMAN", "1_HUMAN", "2_HUMAN"]),
    verified_pr: z.literal(true),
    may_land: z.boolean(),
    blocked_by: z.array(z.string()),
    inline_reads: z.array(z.string()),
    waived: z.array(z.string()).length(0),
    session_approvals: z.array(z.string()).length(0),
  })
  .passthrough();

export const count = z.number().int().nonnegative().safe();
export const identifier = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[a-zA-Z0-9_=+/-]+$/);
export const checkName = z
  .string()
  .min(1)
  .max(512)
  .refine((s) => !/\p{Cc}/u.test(s) && s.trim().length > 0);

export const completedCheck = z
  .object({
    name: checkName,
    runId: z
      .string()
      .regex(/^[1-9][0-9]*$/)
      .max(32)
      .nullable()
      .optional(),
    checkRunId: identifier.optional(),
    statusContextId: identifier.optional(),
    runAttempt: z.number().int().positive().safe().optional(),
    event: identifier.optional(),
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
  })
  .refine((c) => !c.statusContextId || !(c.checkRunId || c.runId || c.runAttempt || c.event));

export const targetSchema = z
  .object({
    baseBranch: checkName,
    baseRefOid: oid,
    baseTipOid: oid,
    headRepo: z.string().nullable(),
  })
  .strict();

const requiredRule = z.object({ required: z.literal(true) }).optional();
const sortedNames = z.array(checkName).transform((names) => [...names].sort());
export const mergeRequirements = z
  .object({
    approvals: z.object({ current: count, requiredCount: count.optional() }),
    conversationsResolved: z.object({
      required: z.boolean().optional(),
      resolved: z.boolean().optional(),
      unresolvedCount: count.optional(),
    }),
    requiredStatusChecks: z.object({ contexts: sortedNames }).optional(),
    branchUpToDate: z.object({ current: z.boolean(), required: z.boolean().optional() }).optional(),
    codeOwnerReview: requiredRule,
    lastPushApproval: requiredRule,
    signedCommits: requiredRule,
    linearHistory: requiredRule,
    requiredWorkflows: requiredRule,
    codeScanning: requiredRule,
    requiredDeployments: z.object({ environments: sortedNames }).optional(),
    mergeQueue: z
      .object({
        required: z.boolean(),
        enabled: z.boolean().optional(),
        inQueue: z.boolean().optional(),
      })
      .optional(),
    stack: z
      .object({ number: count, size: count, position: count, baseRefName: checkName })
      .optional(),
  })
  .strict();
export const reviewDecision = z
  .enum(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"])
  .nullable();
export const resolvedThreads = z
  .array(z.object({ id: identifier, isOutdated: z.boolean(), commentIds: z.array(identifier) }))
  .transform((threads) => [...threads].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
export const minimizedCommentIds = z
  .array(identifier)
  .transform((ids) => [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
export const evidenceSchema = z
  .object({
    checks: z.array(completedCheck),
    required: z.array(checkName),
    approvalIds: z.array(identifier),
    resolvedThreads: resolvedThreads.optional(),
    minimizedCommentIds: minimizedCommentIds.optional(),
    requirements: mergeRequirements.optional(),
    reviewDecision,
  })
  .strict();

export type ObservedTarget = z.infer<typeof targetSchema>;
export type Evidence = z.infer<typeof evidenceSchema>;

function checkIdentityProblem(check: Evidence["checks"][number], head: string) {
  if (check.scope || (check.commitOid && check.commitOid !== head))
    return `Not a head check: ${check.name}`;
  if (check.conclusion === "SUCCESS" && !check.checkRunId && !check.statusContextId)
    return `Missing check identity: ${check.name}`;
  return undefined;
}

export function completedChecks(checks: Evidence["checks"], head: string) {
  const problems: string[] = [];
  const seen = new Set<string>();
  const failures: string[] = [];
  for (const check of checks) {
    const problem = checkIdentityProblem(check, head);
    if (problem) problems.push(problem);
    if (seen.has(check.name)) problems.push(`Ambiguous check: ${check.name}`);
    seen.add(check.name);
    if (check.conclusion === "SUCCESS") continue;
    if (check.conclusion === "FAILURE" && check.runId) failures.push(check.name);
    else problems.push(`${check.name} ${check.conclusion}`);
  }
  return { seen, failures, problems };
}

export function reviewEvidenceProblems(evidence: Evidence, incomplete = false): string[] {
  const { requirements: rules, approvalIds, reviewDecision } = evidence;
  const issues: string[] = [];
  if (!rules) issues.push("Merge requirements unavailable");
  else {
    const { approvals, conversationsResolved } = rules;
    if (
      incomplete ||
      approvalIds.length !== approvals.current ||
      new Set(approvalIds).size !== approvals.current
    )
      issues.push("Approval identities incomplete or inconsistent");
    if (approvals.requiredCount === undefined || approvals.current < approvals.requiredCount)
      issues.push("Required approvals incomplete");
    if (!conversationsResolved.resolved || conversationsResolved.unresolvedCount !== 0)
      issues.push("Review conversations unresolved or unknown");
    if (rules.branchUpToDate?.current === false) issues.push("Branch behind base");
  }
  if (reviewDecision && reviewDecision !== "APPROVED") issues.push(`Review ${reviewDecision}`);
  return issues;
}

export function hasGreenEvidence(snapshot: Snapshot): boolean {
  const { target, evidence, state, draft, failedChecks, reasons } = snapshot;
  if (
    state !== "green" ||
    draft ||
    !target ||
    !evidence?.checks.length ||
    failedChecks.length ||
    reasons.length
  )
    return false;
  const { seen, failures, problems } = completedChecks(evidence.checks, snapshot.head);
  const rules = evidence.requirements;
  return (
    !problems.length &&
    !failures.length &&
    !reviewEvidenceProblems(evidence).length &&
    !rules?.mergeQueue?.inQueue &&
    evidence.required.every((name) => seen.has(name)) &&
    (rules?.requiredStatusChecks?.contexts ?? []).every((name) => seen.has(name))
  );
}

export function hasFailureEvidence(snapshot: Snapshot): boolean {
  if (snapshot.state !== "failed" || snapshot.draft || !snapshot.target || !snapshot.evidence)
    return false;
  const { failures, problems } = completedChecks(snapshot.evidence.checks, snapshot.head);
  const names = new Set(snapshot.failedChecks);
  return (
    !problems.length &&
    failures.length > 0 &&
    failures.length === names.size &&
    failures.length === snapshot.failedChecks.length &&
    failures.every((name) => names.has(name))
  );
}

type Revision = Pick<Snapshot, "head" | "target">;

export function sameTarget(a: Revision, b: Revision): boolean {
  return a.head === b.head && isDeepStrictEqual(a.target, b.target);
}

export class ObservationChanged extends Error {
  constructor(readonly current: Snapshot) {
    super("Remote evidence changed before the edit");
  }
}

function selectedFailure(snapshot: Snapshot, check: string) {
  return snapshot.evidence?.checks.find((c) => c.name === check && c.conclusion === "FAILURE");
}

export function requireRepairEvidence(snapshot: Snapshot, repo: string, check: string) {
  const failed = selectedFailure(snapshot, check);
  if (
    snapshot.draft ||
    snapshot.state !== "failed" ||
    snapshot.target?.headRepo?.toLowerCase() !== repo.toLowerCase() ||
    !failed?.checkRunId ||
    !failed.runId ||
    !failed.runAttempt ||
    failed.event !== "pull_request"
  )
    throw new Error(
      "Repair requires a same-repository pull_request failure with a run, attempt and check ID",
    );
}

export function revalidateFailure(initial: Snapshot, current: Snapshot, check: string) {
  if (
    !sameTarget(initial, current) ||
    current.draft ||
    current.state !== "failed" ||
    !current.failedChecks.includes(check) ||
    !isDeepStrictEqual(selectedFailure(initial, check), selectedFailure(current, check))
  ) {
    throw new ObservationChanged(current);
  }
}
