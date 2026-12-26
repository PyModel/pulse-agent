// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { isAbsolute, relative, sep } from "node:path";
import type { PulseConfig } from "../core/config.js";
import { isPathInsideRoot, resolveRealPathLexical } from "../core/fs-guard.js";
import { type RunSnapshot, type VerifiedFiles, captureFiles, commit, push } from "../core/git.js";
import type { CIJob, CommitPushReason, RunReport } from "../core/models.js";
import { isCommittable } from "../core/models.js";
import {
  PROTOCOL_SCHEMA_VERSION,
  RunDryRunOutputSchema,
  type RunEvent,
  RunEventSchema,
  emitCommandError,
  formatValidatedJson,
} from "../core/protocol.js";
import type { RunnerCallback } from "../core/runner.js";
import { MAX_AGENT_TIMEOUT_SECONDS } from "../drivers/registry.js";
import type { AgentDriver, FixOptions } from "../drivers/types.js";

const MAX_ATTEMPTS_CAP = 20;

export interface RunOptions {
  agent: string;
  agentCmd?: string;
  repo: string;
  maxAttempts?: number;
  output: string;
  dryRun: boolean;
  failFast: boolean;
  jobs?: string | string[];
  push?: boolean;
  commit?: boolean;
  fixPaths?: string[];
  watch: boolean;
  watchFix?: boolean;
  debounce: number;
  model?: string;
  timeout?: number;
}

export interface ResolvedOptions {
  agent: string;
  agentCmd?: string;
  repo: string;
  maxAttempts: number;
  output: string;
  dryRun: boolean;
  failFast: boolean;
  jobs: string[] | null;
  push: boolean;
  commit: boolean;
  fixPaths: string[];
  watch: boolean;
  debounce: number;
  model?: string;
  timeout?: number;
  excludeJobs: string[] | null;
  classification: "llm" | "none";
  config: PulseConfig | null;
}

export interface CommitPushResult {
  sha: string | null;
  pushed: boolean;
  reason: CommitPushReason;
}

function normalizeJobsSelector(
  cliJobs: string | string[] | undefined,
  cfgInclude: string[] | undefined,
): string[] | null {
  if (Array.isArray(cliJobs)) {
    return cliJobs.map((j) => j.trim()).filter(Boolean);
  }
  if (typeof cliJobs === "string") {
    return cliJobs
      .split(",")
      .map((j) => j.trim())
      .filter(Boolean);
  }
  if (cfgInclude !== undefined) {
    return cfgInclude.map((j) => j.trim()).filter(Boolean);
  }
  return null;
}

export function resolveOptions(opts: RunOptions, cfg: PulseConfig | null): ResolvedOptions {
  // R25: Keep jobs as string[] | null (never comma-join/split config entries) and keep
  // `push` strictly CLI-only (legacy `.pulse.yml` `push: true` never grants push authority).
  return {
    agent: opts.agent,
    agentCmd: opts.agentCmd,
    repo: opts.repo,
    maxAttempts: opts.watch && !opts.watchFix ? 1 : (opts.maxAttempts ?? cfg?.max_attempts ?? 3),
    output: opts.output,
    dryRun: opts.dryRun,
    failFast: opts.failFast,
    jobs: normalizeJobsSelector(opts.jobs, cfg?.jobs?.include),
    push: opts.push === true,
    commit: opts.commit === true || opts.push === true,
    fixPaths: opts.fixPaths ?? [],
    watch: opts.watch,
    debounce: opts.debounce,
    model: opts.model,
    timeout: opts.timeout,
    excludeJobs: cfg?.jobs?.exclude ?? null,
    classification: cfg?.classification ?? "llm",
    config: cfg,
  };
}

export function validateFixPath(repoRoot: string, rawPath: string): string | null {
  if (!rawPath || rawPath.trim() !== rawPath || /[\0\r\n]/.test(rawPath)) {
    return `Invalid --fix-path value: ${JSON.stringify(rawPath)}`;
  }
  if (isAbsolute(rawPath) || rawPath.includes("\\")) {
    return `--fix-path must be a repository-relative POSIX path: ${rawPath}`;
  }
  const segments = rawPath.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) {
    return `--fix-path must not contain empty, '.', or '..' segments: ${rawPath}`;
  }
  const first = segments[0]?.toLowerCase();
  if (first === ".git") {
    return `--fix-path must not target .git metadata: ${rawPath}`;
  }
  try {
    const resolved = resolveRealPathLexical(repoRoot, rawPath);
    const rootResolved = resolveRealPathLexical(repoRoot, ".");
    if (!isPathInsideRoot(rootResolved, resolved)) {
      return `--fix-path escapes repository root: ${rawPath}`;
    }
    const rel = relative(rootResolved, resolved);
    if (!rel || rel === ".git" || rel.startsWith(`.git${sep}`)) {
      return `--fix-path must not target .git metadata: ${rawPath}`;
    }
  } catch {
    return `Invalid --fix-path value: ${rawPath}`;
  }
  return null;
}

function validateCommitPaths(opts: ResolvedOptions, repoRoot: string): string | null {
  if (opts.dryRun || !opts.commit || opts.maxAttempts <= 1) return null;
  if (!opts.fixPaths.length) {
    return "Automatic commit and push require --fix-path with exact authorized paths";
  }
  for (const p of opts.fixPaths) {
    const err = validateFixPath(repoRoot, p);
    if (err) return err;
  }
  return null;
}

function validateTimingAndModel(opts: ResolvedOptions): string | null {
  if (
    !Number.isSafeInteger(opts.maxAttempts) ||
    opts.maxAttempts <= 0 ||
    opts.maxAttempts > MAX_ATTEMPTS_CAP ||
    !Number.isFinite(opts.debounce) ||
    opts.debounce < 0 ||
    !["text", "json", "ndjson"].includes(opts.output)
  ) {
    return "Invalid maximum attempts, debounce interval or output format";
  }
  if (
    opts.timeout !== undefined &&
    (!Number.isSafeInteger(opts.timeout) ||
      opts.timeout <= 0 ||
      opts.timeout > MAX_AGENT_TIMEOUT_SECONDS)
  ) {
    return `Expected --timeout to be an integer between 1 and ${MAX_AGENT_TIMEOUT_SECONDS}`;
  }
  if (
    opts.model !== undefined &&
    (!opts.model.trim() || opts.model.startsWith("-") || /[\0\r\n]/.test(opts.model))
  ) {
    return "Invalid --model identifier";
  }
  return null;
}

export function validOptions(opts: ResolvedOptions, repoRoot: string): boolean {
  const err =
    validateTimingAndModel(opts) ??
    validateCommitPaths(opts, repoRoot) ??
    (opts.watch && !opts.dryRun && opts.output !== "text"
      ? "Interactive watch requires text output"
      : null);
  if (err) {
    emitCommandError(opts.output, err);
    return false;
  }
  return true;
}

export function verifyFixes(repoRoot: string, opts: ResolvedOptions, driver: AgentDriver) {
  let verified: VerifiedFiles | undefined;
  const fixOptions: FixOptions = {
    ...(opts.commit && opts.fixPaths.length > 0 ? { allowedPaths: opts.fixPaths } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.timeout !== undefined ? { timeoutSeconds: opts.timeout } : {}),
  };
  const hasFixOptions = Object.keys(fixOptions).length > 0;
  const wrapped: AgentDriver = {
    name: driver.name,
    get onOutput() {
      return driver.onOutput;
    },
    set onOutput(callback) {
      driver.onOutput = callback;
    },
    async fix(context, signal, callOpts) {
      const merged = hasFixOptions || callOpts ? { ...fixOptions, ...callOpts } : undefined;
      const outcome = await driver.fix(context, signal, merged);
      if (opts.commit && outcome.applied && !signal?.aborted) {
        verified = captureFiles(repoRoot, opts.fixPaths);
      }
      return outcome;
    },
  };
  return {
    driver: wrapped,
    get verified() {
      return verified;
    },
  };
}

/** R60: Only persist/display a commit SHA when the commit itself passed verification. */
export function verifiedCommitSha(result: CommitPushResult): string | null {
  return result.reason === "ok" || result.reason === "push_failed" ? result.sha : null;
}

export function autoCommitPush(
  repoRoot: string,
  snap: RunSnapshot | null,
  report: RunReport,
  opts: ResolvedOptions,
  verified: VerifiedFiles | undefined,
): CommitPushResult {
  if (report.overallStatus !== "passed") return { sha: null, pushed: false, reason: "run_failed" };
  if (!opts.commit || opts.maxAttempts === 1) return { sha: null, pushed: false, reason: "ok" };
  if (report.fixedJobs.length === 0) return { sha: null, pushed: false, reason: "no_fixed_jobs" };

  if (!snap || !isCommittable(snap)) return { sha: null, pushed: false, reason: "dirty_pre_run" };
  if (!verified) throw new Error("Missing pre-verification file evidence");
  const cr = commit(repoRoot, report.fixedJobs, opts.fixPaths, snap, verified);
  if (!cr.ok) {
    // R10: Never leak plain-text stderr during machine-readable json/ndjson runs.
    if (opts.output === "text") console.error(cr.message);
    return { sha: null, pushed: false, reason: cr.reason };
  }

  if (!opts.push) {
    return { sha: cr.sha, pushed: false, reason: "ok" };
  }

  const pr = push(repoRoot, { before: snap, sha: cr.sha });
  if (!pr.ok) {
    if (opts.output === "text") console.error(pr.error);
    return { sha: cr.sha, pushed: false, reason: "push_failed" };
  }
  return { sha: cr.sha, pushed: true, reason: "ok" };
}

export function deliveryCode(report: RunReport, result: CommitPushResult, output: string): number {
  if (["dirty_pre_run", "nothing_staged", "commit_failed", "push_failed"].includes(result.reason)) {
    if (output === "text") console.error("Pulse delivery failed:", result.reason);
    return 1;
  }
  return report.exitCode();
}

export function buildReportPayload(report: RunReport, result: CommitPushResult) {
  return {
    schema_version: PROTOCOL_SCHEMA_VERSION,
    agent: report.agent,
    overall_status: report.overallStatus,
    jobs: report.jobs.map((j) => ({
      name: j.name,
      status: j.status,
      attempts: j.attempts,
      driver: j.driver,
      skip_reason: j.skipReason,
      error_log: j.errorLog,
      files_modified: j.filesModified,
      ...(j.durationSeconds !== undefined ? { duration_seconds: j.durationSeconds } : {}),
      ...(j.exitCode !== undefined ? { exit_code: j.exitCode } : {}),
    })),
    delivery: result,
    ...(report.durationSeconds !== undefined ? { duration_seconds: report.durationSeconds } : {}),
  };
}

export function emitNdjsonEvent(event: RunEvent): void {
  console.log(formatValidatedJson(RunEventSchema, event));
}

export function createNdjsonCallback(): RunnerCallback {
  return {
    jobStarted(jobName, attempt, maxAttempts) {
      emitNdjsonEvent({
        schema_version: PROTOCOL_SCHEMA_VERSION,
        type: "job_start",
        timestamp: new Date().toISOString(),
        job: jobName,
        attempt,
        max_attempts: maxAttempts,
      });
    },
    jobLogUpdate() {},
    jobFinished(_jobName, result) {
      emitNdjsonEvent({
        schema_version: PROTOCOL_SCHEMA_VERSION,
        type: "job_finish",
        timestamp: new Date().toISOString(),
        job: {
          name: result.name,
          status: result.status,
          attempts: result.attempts,
          driver: result.driver,
          skip_reason: result.skipReason,
          error_log: result.errorLog,
          files_modified: result.filesModified,
          ...(result.durationSeconds !== undefined
            ? { duration_seconds: result.durationSeconds }
            : {}),
          ...(result.exitCode !== undefined ? { exit_code: result.exitCode } : {}),
        },
      });
    },
    driverStarted(jobName, driverName) {
      emitNdjsonEvent({
        schema_version: PROTOCOL_SCHEMA_VERSION,
        type: "driver_start",
        timestamp: new Date().toISOString(),
        job: jobName,
        driver: driverName,
      });
    },
    driverLogUpdate(jobName, log) {
      emitNdjsonEvent({
        schema_version: PROTOCOL_SCHEMA_VERSION,
        type: "driver_output",
        timestamp: new Date().toISOString(),
        job: jobName,
        log,
      });
    },
  };
}

export function printUncommittedNotice(): void {
  console.error(
    "pulse: uncommitted changes present in working tree; auto-commit will be skipped for this run",
  );
}

export function serializeDryRunJobs(jobs: CIJob[]) {
  return jobs.map((j) => ({
    name: j.name,
    stage: j.stage,
    script: j.script,
    source_file: j.sourceFile,
    skip_reason: j.skipReason,
  }));
}

export function printDryRun(jobs: CIJob[], opts: ResolvedOptions): void {
  const runnable = jobs.filter((j) => !j.skipReason);
  const skipped = jobs.filter((j) => j.skipReason);
  if (opts.output === "ndjson") {
    emitNdjsonEvent({
      schema_version: PROTOCOL_SCHEMA_VERSION,
      type: "dry_run",
      timestamp: new Date().toISOString(),
      agent: opts.agent,
      runnable_count: runnable.length,
      skipped_count: skipped.length,
      jobs: serializeDryRunJobs(jobs),
    });
    return;
  }
  if (opts.output === "json") {
    console.log(
      formatValidatedJson(
        RunDryRunOutputSchema,
        {
          schema_version: PROTOCOL_SCHEMA_VERSION,
          mode: "dry_run",
          agent: opts.agent,
          runnable_count: runnable.length,
          skipped_count: skipped.length,
          jobs: serializeDryRunJobs(jobs),
        },
        true,
      ),
    );
    return;
  }
  console.log(`pulse run: dry-run ${runnable.length} runnable, ${skipped.length} skipped`);
  for (const j of runnable) {
    const cmd = j.script.join(" && ").slice(0, 80);
    console.log(`  \u25b6 [${j.stage}] ${j.name}: ${cmd}`);
  }
  for (const j of skipped) {
    console.log(`  \u23ed [${j.stage}] ${j.name} -- ${j.skipReason}`);
  }
}
