// SPDX-License-Identifier: MIT
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { Snapshot } from "./types.js";

export const oid = z.string().regex(/^[0-9a-f]{40}$/);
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
export const evidenceSchema = z
  .object({
    checks: z.array(completedCheck),
    required: z.array(checkName),
    approvalIds: z.array(identifier),
    resolvedThreads: resolvedThreads.optional(),
    requirements: mergeRequirements.optional(),
    reviewDecision,
  })
  .strict();

export type ObservedTarget = z.infer<typeof targetSchema>;
export type Evidence = z.infer<typeof evidenceSchema>;

export function sameTarget(a: Snapshot, b: Snapshot): boolean {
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
