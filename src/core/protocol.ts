// SPDX-License-Identifier: MIT
import { z } from "zod";
import {
  type Evidence,
  checkName,
  evidenceSchema,
  hasFailureEvidence,
  hasGreenEvidence,
  liveGateSchema,
  oid,
  sameTarget,
  targetSchema,
} from "../pr/evidence.js";
import { type Snapshot, isValidGitHubRepo } from "../pr/types.js";
import { redact } from "../util.js";

export const PROTOCOL_SCHEMA_VERSION = 1 as const;

export const DoctorCheckSchema = z
  .object({
    name: z.string(),
    status: z.enum(["pass", "fail", "warn", "skip"]),
    message: z.string(),
  })
  .strict();

const DoctorAgentsSchema = z
  .object({
    available: z.array(z.string()),
    configured: z.array(z.string()),
    builtin: z.array(z.string()),
  })
  .strict();

export const DoctorOutputSchema = z
  .object({
    schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
    ok: z.boolean(),
    checks: z.array(DoctorCheckSchema),
    agents: DoctorAgentsSchema,
  })
  .strict();

export const StewardEventSchema = z
  .object({
    schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
    repo: z.string(),
    pr: z.number().int().positive(),
    status: z.enum([
      "skipped",
      "watching",
      "waiting",
      "planned",
      "pushed",
      "answered",
      "failed",
      "stopped",
    ]),
    detail: z.string(),
    head: z.string().optional(),
    usd: z.number().nonnegative().optional(),
  })
  .strict();

export const DryRunJobSchema = z
  .object({
    name: z.string(),
    stage: z.string(),
    script: z.array(z.string()),
    source_file: z.string(),
    skip_reason: z.string().nullable(),
  })
  .strict();

export const RunDryRunOutputSchema = z
  .object({
    schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
    mode: z.literal("dry_run"),
    agent: z.string(),
    runnable_count: z.number().int().nonnegative(),
    skipped_count: z.number().int().nonnegative(),
    jobs: z.array(DryRunJobSchema),
  })
  .strict();

export const RunJobResultSchema = z
  .object({
    name: z.string(),
    status: z.enum(["passed", "escalated", "skipped", "not_run", "failed"]),
    attempts: z.number().int().nonnegative(),
    driver: z.string().nullable(),
    skip_reason: z.string().nullable(),
    error_log: z.string(),
    files_modified: z.boolean(),
    duration_seconds: z.number().nonnegative().optional(),
    exit_code: z.number().int().optional(),
  })
  .strict();

export const RunDeliverySchema = z
  .object({
    sha: z.string().nullable(),
    pushed: z.boolean(),
    reason: z.enum([
      "ok",
      "dirty_pre_run",
      "run_failed",
      "no_fixed_jobs",
      "nothing_staged",
      "commit_failed",
      "push_failed",
    ]),
  })
  .strict();

export const RunOutputSchema = z
  .object({
    schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
    agent: z.string(),
    overall_status: z.enum(["passed", "failed"]),
    jobs: z.array(RunJobResultSchema),
    delivery: RunDeliverySchema,
    duration_seconds: z.number().nonnegative().optional(),
  })
  .strict();

export const RunNoJobsOutputSchema = z
  .object({
    schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
    agent: z.string(),
    overall_status: z.literal("failed"),
    jobs: z.array(z.never()),
    reason: z.string(),
  })
  .strict();

export const RunEventSchema = z.discriminatedUnion("type", [
  z
    .object({
      schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
      type: z.literal("dry_run"),
      timestamp: z.string(),
      agent: z.string(),
      runnable_count: z.number().int().nonnegative(),
      skipped_count: z.number().int().nonnegative(),
      jobs: z.array(DryRunJobSchema),
    })
    .strict(),
  z
    .object({
      schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
      type: z.literal("no_jobs"),
      timestamp: z.string(),
      agent: z.string(),
      reason: z.string(),
    })
    .strict(),
  z
    .object({
      schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
      type: z.literal("run_start"),
      timestamp: z.string(),
      agent: z.string(),
      jobs: z.array(z.string()),
    })
    .strict(),
  z
    .object({
      schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
      type: z.literal("job_start"),
      timestamp: z.string(),
      job: z.string(),
      attempt: z.number().int().positive(),
      max_attempts: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
      type: z.literal("job_finish"),
      timestamp: z.string(),
      job: RunJobResultSchema,
    })
    .strict(),
  z
    .object({
      schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
      type: z.literal("driver_start"),
      timestamp: z.string(),
      job: z.string(),
      driver: z.string(),
    })
    .strict(),
  z
    .object({
      schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
      type: z.literal("driver_output"),
      timestamp: z.string(),
      job: z.string(),
      log: z.string(),
    })
    .strict(),
  z
    .object({
      schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
      type: z.literal("run_finish"),
      timestamp: z.string(),
      report: RunOutputSchema,
    })
    .strict(),
  z
    .object({
      schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
      type: z.literal("run_aborted"),
      timestamp: z.string(),
      agent: z.string(),
      exit_code: z.number().int(),
    })
    .strict(),
  z
    .object({
      schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
      type: z.literal("run_error"),
      timestamp: z.string(),
      message: z.string(),
    })
    .strict(),
]);

export const GenerateDryRunOutputSchema = z
  .object({
    schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
    mode: z.literal("dry_run"),
    languages: z.array(z.string()),
    packageManager: z.string().nullable(),
    frameworks: z.array(z.string()),
    ciPlatform: z.string().nullable(),
    hasTestJobs: z.boolean(),
    existingCIFile: z.string().nullable(),
  })
  .strict();

export const GenerateOutputSchema = z
  .object({
    schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
    agent: z.string(),
    generated: z.string(),
  })
  .strict();

export const HistoryEntryOutputSchema = z
  .object({
    v: z.number().int().positive(),
    job: z.string(),
    status: z.enum(["passed", "fixed", "escalated"]),
    agent: z.string().nullable(),
    attempts: z.number().int().nonnegative(),
    errorFirstLine: z.string().nullable(),
    branch: z.string().nullable(),
    commitSha: z.string().nullable(),
    runs: z.number().int().positive(),
    firstAt: z.string(),
    lastAt: z.string(),
  })
  .strict();

export const HistoryOutputSchema = z
  .object({
    schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
    finalized: z.array(HistoryEntryOutputSchema),
    ongoing: z.array(HistoryEntryOutputSchema),
  })
  .strict();

export const GateVerdictOutputSchema = z
  .object({
    schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
    pr: z.union([z.number().int(), z.string()]).nullable().optional(),
    head_sha: z.string().regex(/^[0-9a-f]{40}$/),
    verdict: z.enum(["0_HUMAN", "1_HUMAN", "2_HUMAN"]),
    class: z.number().int().min(0).max(2),
    humans_required: z.number().int().nonnegative(),
    humans_available: z.number().int().positive(),
    seats_short: z.number().int().nonnegative(),
    humans_counted: z.array(z.string()),
    reapproval_needed: z.array(z.string()),
    signals_required: z.array(z.string()),
    waived: z.array(z.string()),
    follow_up: z.array(z.string()),
    may_land: z.boolean(),
    blocked_by: z.array(z.string()),
    reasons: z.array(z.string()),
    policy_files: z.array(z.string()),
    inline_reads: z.array(z.string()),
  })
  .passthrough();

const snapshot: z.ZodType<Snapshot & { evidence: Evidence }> = z
  .object({
    head: oid,
    state: z.enum(["pending", "failed", "blocked", "green"]),
    draft: z.boolean(),
    reasons: z.array(z.string()),
    failedChecks: z.array(checkName),
    readyDelayMs: z.number().nonnegative().finite().optional(),
    target: targetSchema.optional(),
    evidence: evidenceSchema,
  })
  .strict();

const observed = z
  .object({
    schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
    repo: z.string().refine(isValidGitHubRepo),
    pr: z.number().int().positive(),
    snapshot,
    gate: z.never().optional(),
    head: z.never().optional(),
    previousTarget: z.never().optional(),
    files: z.never().optional(),
    verification: z.never().optional(),
    error: z.never().optional(),
  })
  .passthrough();

const readySnapshot = snapshot.refine((s) => hasGreenEvidence(s) && !s.readyDelayMs);
const edits = z.array(z.string().min(1));
const localResult = observed
  .extend({
    status: z.enum(["local_candidate", "not_reproduced"]),
    files: edits,
    snapshot: snapshot.optional(),
    head: oid.optional(),
    verification: z.literal("unavailable").optional(),
    error: z.string().optional(),
  })
  .refine((r) => {
    const edited = r.files.length > 0;
    if ((r.status === "local_candidate") !== edited) return false;
    return r.verification === "unavailable"
      ? !r.snapshot && !!r.head && r.error !== undefined
      : !!r.snapshot && !r.head && r.error === undefined;
  });

export const PrOutputSchema = z.discriminatedUnion("status", [
  observed
    .extend({
      status: z.literal("ready"),
      snapshot: readySnapshot,
      gate: liveGateSchema,
    })
    .refine(
      ({ gate, snapshot, pr }) =>
        gate.pr === pr &&
        gate.head_sha === snapshot.head &&
        gate.may_land &&
        !gate.blocked_by.length,
    ),
  observed.extend({ status: z.literal("gate_required"), snapshot: readySnapshot }),
  observed
    .extend({ status: z.literal("blocked"), gate: liveGateSchema.optional() })
    .refine(
      ({ gate, snapshot, pr }) =>
        !gate ||
        (gate.pr === pr &&
          gate.head_sha === snapshot.head &&
          !gate.may_land &&
          gate.blocked_by.length > 0),
    ),
  observed.extend({
    status: z.literal("failed"),
    snapshot: snapshot.refine(hasFailureEvidence),
  }),
  observed.extend({
    status: z.literal("pending"),
    snapshot: snapshot.refine(
      (s) => s.state === "pending" || (s.state === "green" && !!s.readyDelayMs),
    ),
  }),
  observed.extend({ status: z.literal("changed") }),
  observed
    .extend({
      status: z.literal("stale"),
      head: oid,
      previousTarget: targetSchema.optional(),
      files: edits.optional(),
    })
    .refine(
      ({ head, previousTarget, snapshot }) =>
        !sameTarget({ head, target: previousTarget }, snapshot),
    ),
  localResult,
]);

export const ErrorOutputSchema = z
  .object({
    schema_version: z.literal(PROTOCOL_SCHEMA_VERSION),
    status: z.literal("error"),
    message: z.string(),
  })
  .strict();

export type RunEvent = z.infer<typeof RunEventSchema>;

export function formatValidatedJson<T extends z.ZodType>(
  schema: T,
  value: unknown,
  pretty = false,
): string {
  const parsed = schema.parse(value);
  return pretty ? JSON.stringify(parsed, null, 2) : JSON.stringify(parsed);
}

/** Emit a redacted error to stderr (validated ErrorOutputSchema JSON when output is json/ndjson). */
export function emitCommandError(output: string, message: string): void {
  const safeMessage = redact(message);
  if (output === "json" || output === "ndjson") {
    console.error(
      formatValidatedJson(ErrorOutputSchema, {
        schema_version: PROTOCOL_SCHEMA_VERSION,
        status: "error",
        message: safeMessage,
      }),
    );
    return;
  }
  console.error(safeMessage);
}
