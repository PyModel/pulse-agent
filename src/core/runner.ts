// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { buildBatchPrompt } from "../drivers/prompt.js";
import type { AgentDriver } from "../drivers/types.js";
import { LocalExecutor } from "./executor.js";
import type { CIJob, ExecResult, FixContext, FixOutcome, JobResult } from "./models.js";
import { RunReport } from "./models.js";

interface JobExecutor {
  runJob(job: CIJob, signal?: AbortSignal): Promise<ExecResult>;
}

const ERROR_LOG_TAIL_CHARS = 4_000;

export interface RunnerCallback {
  jobStarted(name: string, attempt: number, maxAttempts: number): void;
  jobLogUpdate(name: string, log: string): void;
  jobFinished(name: string, result: JobResult): void;
  driverStarted(name: string, driverName: string): void;
  driverLogUpdate(name: string, log: string): void;
}

class NullCallback implements RunnerCallback {
  jobStarted(_name: string, _attempt: number, _maxAttempts: number): void {}
  jobLogUpdate(_name: string, _log: string): void {}
  jobFinished(_name: string, _result: JobResult): void {}
  driverStarted(_name: string, _driverName: string): void {}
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
        this.markAborted(pending, attempt, results);
        return;
      }

      const useFailFast = this.config.failFast && attempt < this.config.maxAttempts;
      const execResults = await this.runJobsParallel(pending, attempt, useFailFast, signal);
      if (signal?.aborted) {
        this.markAborted(pending, attempt, results);
        return;
      }

      const { failed, cancelled } = this.classifyResults(pending, execResults, attempt, results);
      if (failed.length === 0) {
        this.markAborted(cancelled, attempt, results);
        return;
      }

      const blocked = [...execResults.values()].some(
        (er) => er.timedOut || ([-1, 124, 126, 127].includes(er.exitCode) && !er.cancelled),
      );
      if (attempt >= this.config.maxAttempts || blocked) {
        this.escalateJobs(failed, attempt, results);
        this.markAborted(cancelled, attempt, results);
        return;
      }

      // Any edit can invalidate an earlier pass. Recheck the whole selected suite.
      const applied = await this.runFixStep(failed, cancelled, attempt, results, signal);
      if (!applied) return;
      for (const job of pending) results.delete(job.name);
    }
  }

  private async runFixStep(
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
    const batchLabel = failed.map(([j]) => j.name).join(", ");

    this.cb.driverStarted(batchLabel, this.driver.name);
    this.driver.onOutput = (log: string) => this.cb.driverLogUpdate(batchLabel, log);
    let outcome: FixOutcome;
    try {
      outcome = await this.driver.fix(batchContext, signal);
    } finally {
      this.driver.onOutput = null;
    }

    if (signal?.aborted) {
      this.markAborted([...failed.map(([job]) => job), ...cancelled], attempt, results);
      return false;
    }
    if (!outcome.applied) {
      this.escalateJobs(failed, attempt, results, outcome.reason);
      this.markAborted(cancelled, attempt, results);
      return false;
    }
    for (const [job] of failed) this.appliedJobs.add(job.name);
    return true;
  }

  private markAborted(jobs: CIJob[], attempt: number, results: Map<string, JobResult>): void {
    for (const job of jobs) {
      if (results.has(job.name)) continue;
      const result: JobResult = {
        name: job.name,
        status: "not_run",
        attempts: attempt,
        driver: null,
        errorLog: "",
        skipReason: "aborted",
        filesModified: this.appliedJobs.has(job.name),
      };
      results.set(job.name, result);
      this.cb.jobFinished(job.name, result);
    }
  }

  private async runJobsParallel(
    jobs: CIJob[],
    attempt: number,
    failFast: boolean,
    external?: AbortSignal,
  ): Promise<Map<string, ExecResult>> {
    for (const job of jobs) {
      this.cb.jobStarted(job.name, attempt, this.config.maxAttempts);
    }

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (external?.aborted) controller.abort();
    else external?.addEventListener("abort", onExternalAbort, { once: true });

    const tasks = jobs.map(async (job): Promise<[string, ExecResult]> => {
      const result = await this.executor.runJob(job, controller.signal);
      if (!result.cancelled) {
        this.cb.jobLogUpdate(job.name, result.log);
        if (failFast && (result.exitCode !== 0 || result.timedOut)) controller.abort();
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
  ): { failed: [CIJob, string][]; cancelled: CIJob[] } {
    const failed: [CIJob, string][] = [];
    const cancelled: CIJob[] = [];
    for (const job of pending) {
      const er = execResults.get(job.name);
      if (!er) continue;
      if (er.cancelled) {
        cancelled.push(job);
        continue;
      }
      if (!er.timedOut && er.exitCode === 0) {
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
        this.cb.jobFinished(job.name, result);
      } else {
        failed.push([job, er.log]);
      }
    }
    return { failed, cancelled };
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
        driver: this.driver.name,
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
