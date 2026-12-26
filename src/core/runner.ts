// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { createHash } from "node:crypto";
import { buildBatchPrompt } from "../drivers/prompt.js";
import type { AgentDriver } from "../drivers/types.js";
import { LocalExecutor } from "./executor.js";
import type { CIJob, ExecResult, FixContext, FixOutcome, JobResult } from "./models.js";
import { RunReport } from "./models.js";

interface JobExecutor {
  runJob(job: CIJob, signal?: AbortSignal): Promise<ExecResult>;
}

const ERROR_LOG_TAIL_CHARS = 4_000;
// Bash can surface a child interruption as 128 + SIGHUP, SIGINT, SIGKILL or SIGTERM.
const BLOCKED_EXIT_CODES = new Set([-1, 124, 126, 127, 129, 130, 137, 143]);
// oxlint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const TIMESTAMP_RE = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g;
const DURATION_RE = /\b\d+(?:\.\d+)?(?:ms|s)\b/g;

function normalizeFailureLog(log: string): string {
  return log
    .slice(-ERROR_LOG_TAIL_CHARS)
    .replace(ANSI_RE, "")
    .replace(TIMESTAMP_RE, "<ts>")
    .replace(DURATION_RE, "<dur>")
    .replace(/\s+/g, " ")
    .trim();
}

function computeFailureSignature(failed: [CIJob, string][]): string | null {
  if (failed.length === 0) return null;
  const parts: string[] = [];
  let hasContent = false;
  for (const [job, log] of [...failed].sort((a, b) => a[0].name.localeCompare(b[0].name))) {
    const norm = normalizeFailureLog(log);
    if (norm.length > 0) hasContent = true;
    parts.push(`${job.name}:${norm}`);
  }
  return hasContent ? createHash("sha256").update(parts.join("\0")).digest("hex") : null;
}

function isBlockedFailure(er: ExecResult): boolean {
  return (
    !er.cancelled &&
    (er.executionError !== undefined || er.timedOut || BLOCKED_EXIT_CODES.has(er.exitCode))
  );
}

export interface RunnerCallback {
  jobStarted(name: string, attempt: number, maxAttempts: number): void;
  jobLogUpdate(name: string, log: string): void;
  jobAttemptFinished?(name: string, result: JobResult): void;
  jobFinished(name: string, result: JobResult): void;
  driverStarted(name: string, driverName: string, jobNames?: string[]): void;
  driverLogUpdate(name: string, log: string): void;
}

class NullCallback implements RunnerCallback {
  jobStarted(_name: string, _attempt: number, _maxAttempts: number): void {}
  jobLogUpdate(_name: string, _log: string): void {}
  jobFinished(_name: string, _result: JobResult): void {}
  driverStarted(_name: string, _driverName: string, _jobNames?: string[]): void {}
  driverLogUpdate(_name: string, _log: string): void {}
}

export interface RunnerConfig {
  maxAttempts: number;
  failFast: boolean;
  jobTimeoutSeconds: number;
}

const DEFAULT_CONFIG: RunnerConfig = {
  maxAttempts: 3,
  failFast: false,
  jobTimeoutSeconds: 300,
};

function notRunResult(name: string): JobResult {
  return {
    name,
    status: "not_run",
    attempts: 0,
    driver: null,
    errorLog: "",
    skipReason: null,
    filesModified: false,
  };
}

export class Runner {
  private repoRoot: string;
  private driver: AgentDriver;
  private config: RunnerConfig;
  private executor: JobExecutor;
  private cb: RunnerCallback;
  private active = false;
  private appliedJobs: Set<string> = new Set();
  private invokedJobs: Set<string> = new Set();
  private executedAttempts: Map<string, number> = new Map();
  private lastFailureSignature: string | null = null;

  constructor(
    repoRoot: string,
    driver: AgentDriver,
    config?: Partial<RunnerConfig>,
    executor?: JobExecutor,
    callback?: RunnerCallback,
  ) {
    this.repoRoot = repoRoot;
    this.driver = driver;
    this.config = { ...DEFAULT_CONFIG, ...config };
    if (!Number.isSafeInteger(this.config.maxAttempts) || this.config.maxAttempts < 1) {
      throw new RangeError("maxAttempts must be a positive safe integer");
    }
    this.executor = executor ?? new LocalExecutor(repoRoot, this.config.jobTimeoutSeconds);
    this.cb = callback ?? new NullCallback();
  }

  async run(jobs: CIJob[], dryRun = false, signal?: AbortSignal): Promise<RunReport> {
    if (this.active) throw new Error("Runner already active");
    if (new Set(jobs.map((j) => j.name)).size !== jobs.length)
      throw new Error("Duplicate job names require distinct identifiers");
    this.active = true;
    try {
      const results = new Map<string, JobResult>();
      this.appliedJobs = new Set<string>();
      this.invokedJobs = new Set<string>();
      this.executedAttempts = new Map<string, number>();
      this.lastFailureSignature = null;
      const runnable = this.partitionJobs(jobs, dryRun, results);

      if (runnable.length !== 0) {
        await this.runAttempts(runnable, results, signal);
      }

      const ordered = jobs.map((j) => results.get(j.name) ?? notRunResult(j.name));
      return new RunReport(ordered, this.driver.name);
    } finally {
      this.active = false;
    }
  }

  private async runAttempts(
    runnable: CIJob[],
    results: Map<string, JobResult>,
    signal?: AbortSignal,
  ): Promise<void> {
    const pending = runnable;
    for (let attempt = 1; attempt <= this.config.maxAttempts; attempt++) {
      if (signal?.aborted) {
        this.markAborted(pending, results);
        return;
      }

      const useFailFast = this.config.failFast && attempt < this.config.maxAttempts;
      const execResults = await this.runJobsParallel(pending, attempt, useFailFast, signal);
      if (signal?.aborted) {
        this.markAborted(pending, results);
        return;
      }

      const shouldContinue = await this.processAttemptResults(
        pending,
        execResults,
        attempt,
        results,
        signal,
      );
      if (!shouldContinue) return;
      for (const job of pending) results.delete(job.name);
    }
  }

  private async processAttemptResults(
    pending: CIJob[],
    execResults: Map<string, ExecResult>,
    attempt: number,
    results: Map<string, JobResult>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const { passed, failed, cancelled } = this.classifyResults(
      pending,
      execResults,
      attempt,
      results,
    );
    if (failed.length === 0) {
      this.emitFinished(passed);
      this.markAborted(cancelled, results);
      return false;
    }

    const blocked = [...execResults.values()].some(isBlockedFailure);
    if (attempt >= this.config.maxAttempts || blocked) {
      this.emitFinished(passed);
      this.escalateJobs(failed, attempt, results);
      this.markAborted(cancelled, results);
      return false;
    }

    const sig = computeFailureSignature(failed);
    if (sig !== null && sig === this.lastFailureSignature) {
      this.emitFinished(passed);
      this.escalateJobs(
        failed,
        attempt,
        results,
        "identical failure signature repeated across attempts",
      );
      this.markAborted(cancelled, results);
      return false;
    }
    this.lastFailureSignature = sig;

    for (const [job, result] of passed) {
      this.cb.jobAttemptFinished?.(job.name, result);
    }

    // Any edit can invalidate an earlier pass. Recheck the whole selected suite.
    return this.runFixStep(pending, passed, failed, cancelled, attempt, results, signal);
  }

  private async runFixStep(
    pending: CIJob[],
    passed: [CIJob, JobResult][],
    failed: [CIJob, string][],
    cancelled: CIJob[],
    attempt: number,
    results: Map<string, JobResult>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const contexts: FixContext[] = failed.map(([job, log]) => ({
      repoRoot: this.repoRoot,
      jobName: job.name,
      command: job.script.join(" && "),
      script: [...job.script],
      errorLog: log,
      attempt,
      promptOverride: null,
    }));

    const batchContext = this.makeBatchContext(contexts);
    const failedNames = failed.map(([j]) => j.name);
    const batchLabel = failedNames.join(", ");

    if (!signal?.aborted) this.cb.driverStarted(batchLabel, this.driver.name, failedNames);
    if (signal?.aborted) {
      this.emitFinished(passed);
      this.markAborted(pending, results);
      return false;
    }
    for (const name of failedNames) this.invokedJobs.add(name);
    this.driver.onOutput = (log: string) => this.cb.driverLogUpdate(batchLabel, log);
    let outcome: FixOutcome;
    try {
      outcome = await this.driver.fix(batchContext, signal);
    } finally {
      this.driver.onOutput = null;
    }

    if (signal?.aborted) {
      // Fixer may have modified files before aborting; invalidate prior-attempt passes.
      for (const job of pending) results.delete(job.name);
      this.markAborted(pending, results);
      return false;
    }
    if (!outcome.applied) {
      this.emitFinished(passed);
      this.escalateJobs(failed, attempt, results, outcome.reason);
      this.markAborted(cancelled, results);
      return false;
    }
    for (const [job] of failed) this.appliedJobs.add(job.name);
    return true;
  }

  private markAborted(jobs: CIJob[], results: Map<string, JobResult>): void {
    for (const job of jobs) {
      if (results.has(job.name)) continue;
      const result: JobResult = {
        name: job.name,
        status: "not_run",
        attempts: this.executedAttempts.get(job.name) ?? 0,
        driver: null,
        errorLog: "",
        skipReason: "aborted",
        filesModified: this.appliedJobs.has(job.name),
      };
      results.set(job.name, result);
      this.cb.jobFinished(job.name, result);
    }
  }

  private emitFinished(passed: [CIJob, JobResult][]): void {
    for (const [job, result] of passed) {
      this.cb.jobFinished(job.name, result);
    }
  }

  private async runJobsParallel(
    jobs: CIJob[],
    attempt: number,
    failFast: boolean,
    external?: AbortSignal,
  ): Promise<Map<string, ExecResult>> {
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (external?.aborted) controller.abort();
    else external?.addEventListener("abort", onExternalAbort, { once: true });

    const started: CIJob[] = [];
    for (const job of jobs) {
      if (controller.signal.aborted) break;
      this.executedAttempts.set(job.name, attempt);
      this.cb.jobStarted(job.name, attempt, this.config.maxAttempts);
      started.push(job);
    }
    if (started.length === 0) {
      external?.removeEventListener("abort", onExternalAbort);
      return new Map();
    }

    let sawBlocked = false;
    const tasks = started.map(async (job): Promise<[string, ExecResult]> => {
      const result = await this.executor.runJob(job, controller.signal);
      if (!result.cancelled) {
        this.cb.jobLogUpdate(job.name, result.log);
        if (isBlockedFailure(result)) {
          sawBlocked = true;
        } else if (failFast && !sawBlocked && result.exitCode !== 0) {
          controller.abort();
        }
      }
      return [job.name, result];
    });
    try {
      return new Map(await Promise.all(tasks));
    } catch (error) {
      controller.abort();
      await Promise.allSettled(tasks);
      throw error;
    } finally {
      external?.removeEventListener("abort", onExternalAbort);
    }
  }

  private classifyResults(
    pending: CIJob[],
    execResults: Map<string, ExecResult>,
    attempt: number,
    results: Map<string, JobResult>,
  ): { passed: [CIJob, JobResult][]; failed: [CIJob, string][]; cancelled: CIJob[] } {
    const passed: [CIJob, JobResult][] = [];
    const failed: [CIJob, string][] = [];
    const cancelled: CIJob[] = [];
    for (const job of pending) {
      const er = execResults.get(job.name);
      if (!er) continue;
      if (er.cancelled) {
        cancelled.push(job);
        continue;
      }
      if (er.exitCode === 0 && !isBlockedFailure(er)) {
        const result: JobResult = {
          name: job.name,
          status: "passed",
          attempts: attempt,
          driver: null,
          errorLog: "",
          skipReason: null,
          filesModified: this.appliedJobs.has(job.name),
        };
        results.set(job.name, result);
        passed.push([job, result]);
      } else {
        failed.push([job, er.log]);
      }
    }
    return { passed, failed, cancelled };
  }

  private escalateJobs(
    failed: [CIJob, string][],
    attempt: number,
    results: Map<string, JobResult>,
    driverReason?: string,
  ): void {
    for (const [job, log] of failed) {
      const prefix = driverReason ? `[driver: ${driverReason}]\n\n` : "";
      const result: JobResult = {
        name: job.name,
        status: "escalated",
        attempts: attempt,
        driver: this.invokedJobs.has(job.name) ? this.driver.name : null,
        errorLog: `${prefix}${log.slice(-ERROR_LOG_TAIL_CHARS)}`,
        skipReason: null,
        filesModified: this.appliedJobs.has(job.name),
      };
      results.set(job.name, result);
      this.cb.jobFinished(job.name, result);
    }
  }

  private partitionJobs(jobs: CIJob[], dryRun: boolean, results: Map<string, JobResult>): CIJob[] {
    const runnable: CIJob[] = [];
    for (const job of jobs) {
      if (job.skipReason) {
        results.set(job.name, {
          name: job.name,
          status: "skipped",
          attempts: 0,
          driver: null,
          errorLog: "",
          skipReason: job.skipReason,
          filesModified: false,
        });
      } else if (dryRun) {
        results.set(job.name, notRunResult(job.name));
      } else {
        runnable.push(job);
      }
    }
    return runnable;
  }

  private makeBatchContext(contexts: FixContext[]): FixContext {
    const [first, ...rest] = contexts;
    if (!first) throw new Error("makeBatchContext called with empty contexts");
    if (rest.length === 0) return first;

    const prompt = buildBatchPrompt(contexts);
    return {
      repoRoot: first.repoRoot,
      jobName: contexts.map((c) => c.jobName).join(", "),
      command: "(batch fix)",
      script: [],
      errorLog: "",
      attempt: first.attempt,
      promptOverride: prompt,
    };
  }
}
