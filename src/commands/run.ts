// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { detectPlatform } from "../core/ci-detect.js";
import { CIParseError, parseCIConfig } from "../core/ci-parser.js";
import { ConfigError, type PulseConfig, loadConfig } from "../core/config.js";
import {
  applyFilter,
  classifyWithLLM,
  loadCache,
  requireSelection,
  saveCache,
} from "../core/filter.js";
import { type RunSnapshot, commit, currentBranch, push, snapshot } from "../core/git.js";
import { type VerifiedFiles, captureFiles, pulseStateIgnored } from "../core/git.js";
import { recordRun } from "../core/history.js";
import type { CIJob, CommitPushReason } from "../core/models.js";
import { type RunReport, isCommittable } from "../core/models.js";
import {
  PROTOCOL_SCHEMA_VERSION,
  RunDryRunOutputSchema,
  type RunEvent,
  RunEventSchema,
  RunNoJobsOutputSchema,
  RunOutputSchema,
  formatValidatedJson,
} from "../core/protocol.js";
import { Runner, type RunnerCallback, type RunnerConfig } from "../core/runner.js";
import {
  AbortedError,
  LockAcquireError,
  PulseLock,
  fileSnapshot,
  waitForChangeThenIdle,
} from "../core/watcher.js";
import { createDriver, listConfiguredAgents } from "../drivers/registry.js";
import type { AgentDriver } from "../drivers/types.js";

export interface RunOptions {
  agent: string;
  agentCmd?: string;
  repo: string;
  maxAttempts?: number;
  output: string;
  dryRun: boolean;
  failFast: boolean;
  jobs?: string;
  push?: boolean;
  commit?: boolean;
  fixPaths?: string[];
  watch: boolean;
  watchFix?: boolean;
  debounce: number;
}

interface ResolvedOptions {
  agent: string;
  agentCmd?: string;
  repo: string;
  maxAttempts: number;
  output: string;
  dryRun: boolean;
  failFast: boolean;
  jobs?: string;
  push: boolean;
  commit: boolean;
  fixPaths: string[];
  watch: boolean;
  debounce: number;
  excludeJobs: string[] | null;
  classification: "llm" | "none";
  config: PulseConfig | null;
}

function resolveOptions(opts: RunOptions, cfg: PulseConfig | null): ResolvedOptions {
  const include = opts.jobs ?? cfg?.jobs?.include?.join(",");
  return {
    agent: opts.agent,
    agentCmd: opts.agentCmd,
    repo: opts.repo,
    maxAttempts: opts.watch && !opts.watchFix ? 1 : (opts.maxAttempts ?? cfg?.max_attempts ?? 3),
    output: opts.output,
    dryRun: opts.dryRun,
    failFast: opts.failFast,
    jobs: include,
    push: opts.push === true,
    commit: opts.commit === true || opts.push === true,
    fixPaths: opts.fixPaths ?? [],
    watch: opts.watch,
    debounce: opts.debounce,
    excludeJobs: cfg?.jobs?.exclude ?? null,
    classification: cfg?.classification ?? "llm",
    config: cfg,
  };
}

interface CommitPushResult {
  sha: string | null;
  pushed: boolean;
  reason: CommitPushReason;
}

function verifyFixes(repoRoot: string, opts: ResolvedOptions, driver: AgentDriver) {
  let verified: VerifiedFiles | undefined;
  const wrapped: AgentDriver = {
    name: driver.name,
    get onOutput() {
      return driver.onOutput;
    },
    set onOutput(callback) {
      driver.onOutput = callback;
    },
    async fix(context, signal) {
      const outcome = await driver.fix(context, signal);
      if (opts.commit && outcome.applied && !signal?.aborted)
        verified = captureFiles(repoRoot, opts.fixPaths);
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

function autoCommitPush(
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
    console.error(cr.message);
    return { sha: cr.sha || null, pushed: false, reason: cr.reason };
  }

  if (!opts.push) {
    return { sha: cr.sha, pushed: false, reason: "ok" };
  }

  const pr = push(repoRoot, { before: snap, sha: cr.sha });
  if (!pr.ok) {
    console.error(pr.error);
    return { sha: cr.sha, pushed: false, reason: "push_failed" };
  }
  return { sha: cr.sha, pushed: true, reason: "ok" };
}

async function parseJobs(repoRoot: string): Promise<CIJob[] | 2> {
  const platform = detectPlatform(repoRoot);
  try {
    return parseCIConfig(repoRoot, platform);
  } catch (err) {
    if (err instanceof CIParseError) {
      console.error(`Error parsing CI config: ${err.message}`);
      return 2;
    }
    throw err;
  }
}

async function classifyJobs(
  allJobs: CIJob[],
  opts: ResolvedOptions,
  repoRoot: string,
  signal: AbortSignal,
): Promise<Record<string, string> | null> {
  const jobNames = allJobs.map((j) => j.name);
  let classifications = loadCache(repoRoot, jobNames);
  if (!classifications) {
    console.error(`PULSE: classifying jobs with ${opts.agent}...`);
    classifications = await classifyWithLLM(
      jobNames,
      opts.agent,
      repoRoot,
      signal,
      opts.config,
      opts.agentCmd,
    );
    if (!classifications)
      throw new Error("Job classification unavailable. Specify trusted local jobs with --jobs.");
    saveCache(repoRoot, jobNames, classifications);
  }
  return classifications;
}

function deliveryCode(report: RunReport, result: CommitPushResult): number {
  if (["dirty_pre_run", "nothing_staged", "commit_failed", "push_failed"].includes(result.reason)) {
    console.error("Pulse delivery failed:", result.reason);
    return 1;
  }
  return report.exitCode();
}

function filterConfig(opts: ResolvedOptions) {
  return {
    only:
      opts.jobs !== undefined
        ? opts.jobs
            .split(",")
            .map((job) => job.trim())
            .filter(Boolean)
        : null,
    exclude: opts.excludeJobs,
  };
}

async function selectJobs(
  allJobs: CIJob[],
  opts: ResolvedOptions,
  repoRoot: string,
  signal: AbortSignal,
) {
  const filterCfg = filterConfig(opts);
  const classifications =
    !filterCfg.only && opts.classification === "llm"
      ? await classifyJobs(allJobs, opts, repoRoot, signal)
      : null;
  const jobs = applyFilter(allJobs, filterCfg, classifications);
  if (!opts.dryRun) requireSelection(jobs, filterCfg.only);
  return jobs;
}

function buildReportPayload(report: RunReport, result: CommitPushResult) {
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
    })),
    delivery: result,
  };
}

function emitNdjsonEvent(event: RunEvent) {
  console.log(formatValidatedJson(RunEventSchema, event));
}

function createNdjsonCallback(): RunnerCallback {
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

async function runHeadless(
  opts: ResolvedOptions,
  repoRoot: string,
  driver: AgentDriver,
  allJobs: CIJob[],
  signal: AbortSignal,
  lock: PulseLock | null,
): Promise<number> {
  const jobs = await selectJobs(allJobs, opts, repoRoot, signal);
  if (signal.aborted) return 130;
  if (opts.dryRun) {
    printDryRun(jobs, opts);
    return 0;
  }
  const snap = opts.commit ? snapshot(repoRoot) : null;
  const historySnap = snap ?? { branch: currentBranch(repoRoot) };
  const evidence = verifyFixes(repoRoot, opts, driver);
  const ndjson = opts.output === "ndjson";
  if (ndjson) {
    emitNdjsonEvent({
      schema_version: PROTOCOL_SCHEMA_VERSION,
      type: "run_start",
      timestamp: new Date().toISOString(),
      agent: opts.agent,
      jobs: jobs.map((j) => j.name),
    });
  }
  const runner = new Runner(
    repoRoot,
    evidence.driver,
    {
      maxAttempts: opts.maxAttempts,
      failFast: opts.failFast,
    },
    undefined,
    ndjson ? createNdjsonCallback() : undefined,
  );
  const report = await runner.run(jobs, false, signal);
  if (signal.aborted) return 130;
  lock?.assertHeld();
  const result = autoCommitPush(repoRoot, snap, report, opts, evidence.verified);
  recordRun(report, { repoRoot, agent: opts.agent, snap: historySnap, commitSha: result.sha });
  const payload = buildReportPayload(report, result);
  if (ndjson) {
    emitNdjsonEvent({
      schema_version: PROTOCOL_SCHEMA_VERSION,
      type: "run_finish",
      timestamp: new Date().toISOString(),
      report: payload,
    });
  } else {
    console.log(formatValidatedJson(RunOutputSchema, payload, true));
  }
  return deliveryCode(report, result);
}

function printUncommittedNotice(): void {
  console.error(
    "pulse: uncommitted changes present in working tree; auto-commit will be skipped for this run",
  );
}

function printDryRun(jobs: CIJob[], opts: ResolvedOptions): void {
  const runnable = jobs.filter((j) => !j.skipReason);
  const skipped = jobs.filter((j) => j.skipReason);
  if (opts.output === "json" || opts.output === "ndjson") {
    console.log(
      formatValidatedJson(
        RunDryRunOutputSchema,
        {
          schema_version: PROTOCOL_SCHEMA_VERSION,
          mode: "dry_run",
          agent: opts.agent,
          runnable_count: runnable.length,
          skipped_count: skipped.length,
          jobs: jobs.map((j) => ({
            name: j.name,
            stage: j.stage,
            script: j.script,
            source_file: j.sourceFile,
            skip_reason: j.skipReason,
          })),
        },
        opts.output === "json",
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

function loadConfigSafe(repoRoot: string): PulseConfig | null | 2 {
  try {
    return loadConfig(repoRoot);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error((err as ConfigError).message);
      return 2;
    }
    throw err;
  }
}

type RunUI = import("../core/ui/run-ui.js").PulseUI;

async function waitForRerun(
  ui: RunUI,
  opts: ResolvedOptions,
  repoRoot: string,
  signal: AbortSignal,
  baseline?: ReturnType<typeof fileSnapshot>,
) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try {
    const key = ui.waitForRerun(controller.signal);
    if (!opts.watch) return await key;
    const fs = waitForChangeThenIdle(
      repoRoot,
      { debounceSeconds: opts.debounce },
      controller.signal,
      baseline,
    )
      .then(() => "rerun" as const)
      .catch((err) => {
        if (err instanceof AbortedError && controller.signal.aborted) return "aborted" as const;
        throw err;
      });
    return await Promise.race([key, fs]);
  } finally {
    signal.removeEventListener("abort", abort);
    controller.abort();
  }
}

async function runUiJobs(
  ui: RunUI,
  opts: ResolvedOptions,
  repoRoot: string,
  driver: AgentDriver,
  jobs: CIJob[],
  signal: AbortSignal,
  lock: PulseLock | null,
): Promise<number> {
  const snap = opts.commit ? snapshot(repoRoot) : null;
  const historySnap = snap ?? { branch: currentBranch(repoRoot) };
  ui.initJobs(jobs);
  const runController = new AbortController();
  const abort = () => runController.abort();
  signal.addEventListener("abort", abort, { once: true });
  ui.setOnAbort(abort);
  try {
    const config: Partial<RunnerConfig> = {
      maxAttempts: opts.maxAttempts,
      failFast: opts.failFast,
    };
    const evidence = verifyFixes(repoRoot, opts, driver);
    const runner = new Runner(repoRoot, evidence.driver, config, undefined, ui.callback);
    const report = await runner.run(jobs, false, runController.signal);
    if (signal.aborted) return 130;
    lock?.assertHeld();
    const result = runController.signal.aborted
      ? { sha: null, pushed: false, reason: "run_failed" as const }
      : autoCommitPush(repoRoot, snap, report, opts, evidence.verified);
    recordRun(report, { repoRoot, agent: opts.agent, snap: historySnap, commitSha: result.sha });
    ui.markDone(report, result.sha, result.pushed, result.reason);
    return runController.signal.aborted ? 130 : deliveryCode(report, result);
  } finally {
    signal.removeEventListener("abort", abort);
    ui.setOnAbort(null);
  }
}
async function runTuiMode(
  opts: ResolvedOptions,
  repoRoot: string,
  driver: AgentDriver,
  allJobs: CIJob[],
  uncommitted: boolean,
  controller: AbortController,
  lock: PulseLock | null,
): Promise<number> {
  const { PulseUI } = await import("../core/ui/run-ui.js");
  const signal = controller.signal;
  const ui = new PulseUI(opts.agent, repoRoot, () => controller.abort());
  try {
    await ui.start();
    ui.setNotice(uncommitted ? "Uncommitted changes. Pulse will skip automatic commit." : "");
    return await runInteractiveLoop(opts, repoRoot, driver, allJobs, signal, ui, lock);
  } finally {
    ui.stop();
  }
}

export async function runRunCommand(rawOpts: RunOptions): Promise<number> {
  const repoRoot = resolve(rawOpts.repo);
  if (!existsSync(repoRoot)) {
    console.error(`Error: repo path not found: ${repoRoot}`);
    return 2;
  }

  let uncommitted = false;
  if (!rawOpts.dryRun && rawOpts.output === "text") {
    const preSnap = snapshot(repoRoot);
    uncommitted = preSnap.branch !== null && !preSnap.clean;
  }

  const fileConfigOrCode = loadConfigSafe(repoRoot);
  if (fileConfigOrCode === 2) return 2;
  const fileConfig = fileConfigOrCode;

  const agent = rawOpts.agent || fileConfig?.agent || (rawOpts.agentCmd ? "custom" : "claude");
  const opts = resolveOptions({ ...rawOpts, agent }, fileConfig);

  let driver: AgentDriver | null;
  try {
    driver = createDriver(opts.agent, fileConfig, opts.agentCmd);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 2;
  }
  if (!driver) {
    console.error(
      `Unknown agent: ${opts.agent}. Valid: ${listConfiguredAgents(fileConfig).join(", ")} or pass --agent-cmd`,
    );
    return 2;
  }
  if (!validOptions(opts)) return 2;
  return runParsedJobs(opts, repoRoot, driver, uncommitted);
}

async function runParsedJobs(
  opts: ResolvedOptions,
  repoRoot: string,
  driver: AgentDriver,
  uncommitted: boolean,
) {
  if (!opts.dryRun && opts.commit && opts.maxAttempts > 1 && !pulseStateIgnored(repoRoot)) {
    console.error(
      "Automatic commits require untracked, ignored .pulse/ and .pulse.lock. Check your Git ignore rules first.",
    );
    return 2;
  }
  const allJobs = await parseJobs(repoRoot);
  if (allJobs === 2) return 2;
  if (uncommitted) printUncommittedNotice();
  if (!allJobs.length) {
    const reason = "No CI configuration or jobs found";
    if (opts.output === "json" || opts.output === "ndjson") {
      console.log(
        formatValidatedJson(RunNoJobsOutputSchema, {
          schema_version: PROTOCOL_SCHEMA_VERSION,
          agent: opts.agent,
          overall_status: "failed",
          jobs: [],
          reason,
        }),
      );
    } else console.log(reason);
    return opts.dryRun ? 0 : 2;
  }

  return runWithSignals(opts, repoRoot, driver, allJobs, uncommitted);
}

async function runWithSignals(
  opts: ResolvedOptions,
  repoRoot: string,
  driver: AgentDriver,
  allJobs: CIJob[],
  uncommitted: boolean,
) {
  const controller = new AbortController();
  let signalCode: number | undefined;
  const interrupt = (code: number) => {
    signalCode ??= code;
    controller.abort();
  };
  const handlers = {
    SIGINT: () => interrupt(130),
    SIGTERM: () => interrupt(143),
    SIGHUP: () => interrupt(129),
  };
  const lock = opts.dryRun
    ? null
    : new PulseLock(repoRoot, { registerSignals: false, onError: (err) => controller.abort(err) });
  if (!acquireWatchLock(lock)) return 2;
  const release = () => lock?.release();
  process.on("exit", release);
  for (const [name, fn] of Object.entries(handlers)) process.on(name, fn);
  try {
    const headless = opts.dryRun || opts.output === "json" || opts.output === "ndjson";
    const code = headless
      ? await runHeadless(opts, repoRoot, driver, allJobs, controller.signal, lock)
      : await runTuiMode(opts, repoRoot, driver, allJobs, uncommitted, controller, lock);
    const reason = controller.signal.reason;
    if (reason instanceof Error && reason.name !== "AbortError") throw reason;
    return signalCode ?? code;
  } catch (error) {
    if (error === controller.signal.reason && error instanceof Error && error.name === "AbortError")
      return signalCode ?? 130;
    throw error;
  } finally {
    for (const [name, fn] of Object.entries(handlers)) process.off(name, fn);
    process.off("exit", release);
    release();
  }
}

function validOptions(opts: ResolvedOptions): boolean {
  if (
    !Number.isSafeInteger(opts.maxAttempts) ||
    opts.maxAttempts <= 0 ||
    !Number.isFinite(opts.debounce) ||
    opts.debounce < 0 ||
    !["text", "json", "ndjson"].includes(opts.output)
  ) {
    console.error("Invalid maximum attempts, debounce interval or output format");
    return false;
  }
  if (!opts.dryRun && opts.commit && opts.maxAttempts > 1 && !opts.fixPaths.length) {
    console.error("Automatic commit and push require --fix-path with exact authorized paths");
    return false;
  }
  if (opts.watch && !opts.dryRun && opts.output !== "text") {
    console.error("Interactive watch requires text output");
    return false;
  }

  return true;
}

function acquireWatchLock(lock: PulseLock | null): boolean {
  try {
    lock?.acquire();
    return true;
  } catch (error) {
    if (!(error instanceof LockAcquireError)) throw error;
    console.error("Pulse watch:", error.message);
    return false;
  }
}

async function runInteractiveLoop(
  opts: ResolvedOptions,
  repoRoot: string,
  driver: AgentDriver,
  allJobs: CIJob[],
  signal: AbortSignal,
  ui: RunUI,
  lock: PulseLock | null,
): Promise<number> {
  let currentJobs = allJobs;
  let lastExitCode = 130;
  while (!signal.aborted) {
    const baseline = opts.watch ? fileSnapshot(repoRoot) : undefined;
    ui.setLoading("Selecting jobs...", 2);
    const jobs = await selectJobs(currentJobs, opts, repoRoot, signal);
    if (signal.aborted) break;
    lock?.assertHeld();
    ui.setLoading("Ready.", 3);
    lastExitCode = await runUiJobs(ui, opts, repoRoot, driver, jobs, signal, lock);
    if (signal.aborted) break;
    if ((await waitForRerun(ui, opts, repoRoot, signal, baseline)) !== "rerun") break;
    const freshJobs = await parseJobs(repoRoot);
    if (freshJobs === 2 || !freshJobs.length) return 2;
    currentJobs = freshJobs;
  }
  return lastExitCode;
}
