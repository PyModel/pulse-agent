// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { detectPlatform } from "../core/ci-detect.js";
import { CIParseError, parseCIConfig } from "../core/ci-parser.js";
import { ConfigError, type PulseConfig, loadConfig } from "../core/config.js";
import {
  applyFilter,
  classifyWithLLM,
  loadCache,
  previewFilter,
  requireSelection,
  saveCache,
} from "../core/filter.js";
import { currentBranch, pulseStateIgnored, snapshot } from "../core/git.js";
import { recordRun } from "../core/history.js";
import type { CIJob } from "../core/models.js";
import {
  PROTOCOL_SCHEMA_VERSION,
  RunNoJobsOutputSchema,
  RunOutputSchema,
  emitCommandError,
  formatValidatedJson,
} from "../core/protocol.js";
import { Runner, type RunnerConfig } from "../core/runner.js";
import { createPlainRunner, runPlainTextLoop } from "../core/ui/plain-runner.js";
import {
  AbortedError,
  LockAcquireError,
  PulseLock,
  type fileSnapshot,
  fileSnapshotAsync,
  waitForChangeThenIdle,
} from "../core/watcher.js";
import { createDriver, listConfiguredAgents, resolveDriverSpec } from "../drivers/registry.js";
import type { AgentDriver } from "../drivers/types.js";
import { redact } from "../util.js";
import {
  type ResolvedOptions,
  type RunOptions,
  autoCommitPush,
  buildReportPayload,
  createNdjsonCallback,
  deliveryCode,
  emitNdjsonEvent,
  printDryRun,
  printUncommittedNotice,
  resolveOptions,
  validOptions,
  verifiedCommitSha,
  verifyFixes,
} from "./run-helpers.js";

export type { RunOptions };

async function parseJobs(repoRoot: string, output: string): Promise<CIJob[] | 2> {
  const platform = detectPlatform(repoRoot);
  try {
    return parseCIConfig(repoRoot, platform);
  } catch (err) {
    if (err instanceof CIParseError) {
      emitCommandError(output, `Error parsing CI config: ${err.message}`);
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
  // EN2: Pass full CIJob[] so cache keys hash (name, stage, script) and prompts include redacted previews.
  let classifications = loadCache(repoRoot, allJobs);
  if (!classifications) {
    // R16: Never leak plain-text progress to stderr in json/ndjson mode.
    if (opts.output === "text") {
      console.error(`PULSE: classifying jobs with ${opts.agent}...`);
    }
    // R77 [Option A]: Verify-only runs (maxAttempts === 1) and dry-run never execute untrusted repo agents.
    const trustRepoAgents = !opts.dryRun && opts.maxAttempts > 1;
    classifications = await classifyWithLLM(
      allJobs,
      opts.agent,
      repoRoot,
      signal,
      opts.config,
      opts.agentCmd,
      { trustRepoAgents, model: opts.model },
    );
    if (!classifications)
      throw new Error("Job classification unavailable. Specify trusted local jobs with --jobs.");
    saveCache(repoRoot, allJobs, classifications);
  }
  return classifications;
}

async function selectJobs(
  allJobs: CIJob[],
  opts: ResolvedOptions,
  repoRoot: string,
  signal: AbortSignal,
): Promise<CIJob[]> {
  const filterCfg = {
    only: opts.jobs,
    exclude: opts.excludeJobs,
  };
  // R16: --dry-run is strictly side-effect-free: read existing cache read-only, never invoke
  // an LLM CLI or write .pulse/jobs.json, and use previewFilter so unsupported jobs list as skipped.
  if (opts.dryRun) {
    const cached =
      !filterCfg.only && opts.classification === "llm" ? loadCache(repoRoot, allJobs) : null;
    return previewFilter(allJobs, filterCfg, cached);
  }
  const classifications =
    !filterCfg.only && opts.classification === "llm"
      ? await classifyJobs(allJobs, opts, repoRoot, signal)
      : null;
  const jobs = applyFilter(allJobs, filterCfg, classifications);
  requireSelection(jobs, filterCfg.only);
  return jobs;
}

function handleHeadlessAbort(
  signal: AbortSignal,
  driverName: string,
  startedStream: boolean,
  getSignalCode: () => number,
  isSignalInterrupted: () => boolean,
): number {
  if (!isSignalInterrupted()) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Run aborted internally");
  }
  const exitCode = getSignalCode();
  if (startedStream) {
    emitNdjsonEvent({
      schema_version: PROTOCOL_SCHEMA_VERSION,
      type: "run_aborted",
      timestamp: new Date().toISOString(),
      agent: driverName,
      exit_code: exitCode,
    });
  }
  return exitCode;
}

function emitHeadlessResult(payload: ReturnType<typeof buildReportPayload>, ndjson: boolean): void {
  if (ndjson) {
    emitNdjsonEvent({
      schema_version: PROTOCOL_SCHEMA_VERSION,
      type: "run_finish",
      timestamp: new Date().toISOString(),
      report: payload,
    });
    return;
  }
  console.log(formatValidatedJson(RunOutputSchema, payload, true));
}

async function runHeadless(
  opts: ResolvedOptions,
  repoRoot: string,
  driver: AgentDriver,
  allJobs: CIJob[],
  signal: AbortSignal,
  lock: PulseLock | null,
  getSignalCode: () => number,
  isSignalInterrupted: () => boolean,
): Promise<number> {
  const jobs = await selectJobs(allJobs, opts, repoRoot, signal);
  if (signal.aborted) {
    return handleHeadlessAbort(signal, driver.name, false, getSignalCode, isSignalInterrupted);
  }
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
      agent: driver.name,
      jobs: jobs.map((j) => j.name),
    });
  }
  try {
    const runner = new Runner(
      repoRoot,
      evidence.driver,
      { maxAttempts: opts.maxAttempts, failFast: opts.failFast },
      undefined,
      ndjson ? createNdjsonCallback() : undefined,
    );
    const report = await runner.run(jobs, false, signal);
    if (signal.aborted) {
      return handleHeadlessAbort(signal, driver.name, ndjson, getSignalCode, isSignalInterrupted);
    }
    lock?.assertHeld();
    const result = autoCommitPush(repoRoot, snap, report, opts, evidence.verified);
    recordRun(report, {
      repoRoot,
      agent: driver.name,
      snap: historySnap,
      commitSha: verifiedCommitSha(result),
    });
    emitHeadlessResult(buildReportPayload(report, result), ndjson);
    return deliveryCode(report, result, opts.output);
  } catch (err) {
    if (ndjson) {
      emitNdjsonEvent({
        schema_version: PROTOCOL_SCHEMA_VERSION,
        type: "run_error",
        timestamp: new Date().toISOString(),
        message: redact(err instanceof Error ? err.message : String(err)),
      });
    }
    throw err;
  }
}

function loadConfigSafe(repoRoot: string, output: string): PulseConfig | null | 2 {
  try {
    return loadConfig(repoRoot);
  } catch (err) {
    if (err instanceof ConfigError) {
      emitCommandError(output, (err as ConfigError).message);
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
    if (!runController.signal.aborted) {
      recordRun(report, {
        repoRoot,
        agent: driver.name,
        snap: historySnap,
        commitSha: verifiedCommitSha(result),
      });
    }
    ui.markDone(report, result.sha, result.pushed, result.reason);
    return runController.signal.aborted ? 130 : deliveryCode(report, result, opts.output);
  } finally {
    signal.removeEventListener("abort", abort);
    ui.setOnAbort(null);
  }
}

export async function loadInteractiveUi(): Promise<typeof import("../core/ui/run-ui.js") | null> {
  // OpenTUI relies on Bun's native FFI (`bun:ffi`) and TTY stdin/stdout for raw mode.
  // R18: Require both stdout and stdin to be TTYs under Bun so piped stdin falls back cleanly.
  if (!process.versions.bun) {
    if (!process.env.VITEST) return null;
  } else if (!process.stdout.isTTY || !process.stdin.isTTY) {
    return null;
  }
  try {
    return await import("../core/ui/run-ui.js");
  } catch {
    return null;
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
  const uiModule = await loadInteractiveUi();
  if (!uiModule) {
    return runPlainTextLoop(repoRoot, driver, allJobs, uncommitted, controller.signal, lock, {
      agent: driver.name,
      maxAttempts: opts.maxAttempts,
      failFast: opts.failFast,
      watch: opts.watch,
      debounce: opts.debounce,
      selectJobs: (jobs, signal) => selectJobs(jobs, opts, repoRoot, signal),
      parseJobs: () => parseJobs(repoRoot, opts.output),
      executeAttempt: async (jobs, drv, cb, signal) => {
        const snap = opts.commit ? snapshot(repoRoot) : null;
        const historySnap = snap ?? { branch: currentBranch(repoRoot) };
        const evidence = verifyFixes(repoRoot, opts, drv);
        const runner = createPlainRunner(
          repoRoot,
          evidence.driver,
          opts.maxAttempts,
          opts.failFast,
          cb,
        );
        const report = await runner.run(jobs, false, signal);
        if (signal.aborted) {
          return { report, sha: null, pushed: false, reason: "run_failed", exitCode: 130 };
        }
        lock?.assertHeld();
        const result = autoCommitPush(repoRoot, snap, report, opts, evidence.verified);
        recordRun(report, {
          repoRoot,
          agent: drv.name,
          snap: historySnap,
          commitSha: verifiedCommitSha(result),
        });
        return { report, ...result, exitCode: deliveryCode(report, result, opts.output) };
      },
    });
  }

  const { PulseUI } = uiModule;
  const signal = controller.signal;
  const ui = new PulseUI(driver.name, repoRoot, () => controller.abort());
  try {
    await ui.start();
    ui.setNotice(uncommitted ? "Uncommitted changes. Pulse will skip automatic commit." : "");
    return await runInteractiveLoop(opts, repoRoot, driver, allJobs, signal, ui, lock);
  } finally {
    ui.stop();
  }
}

function resolveRunDriver(
  opts: ResolvedOptions,
  fileConfig: PulseConfig | null,
): AgentDriver | null {
  if (opts.dryRun) {
    const spec = resolveDriverSpec(opts.agent, fileConfig, opts.agentCmd, {
      trustRepoAgents: true,
    });
    if (!spec) return null;
    return {
      name: spec.name,
      onOutput: null,
      async fix() {
        return { applied: false, reason: "Dry run does not execute agents", driverLog: "" };
      },
    };
  }
  return createDriver(opts.agent, fileConfig, opts.agentCmd, {
    trustRepoAgents: true,
  });
}

export async function runRunCommand(rawOpts: RunOptions): Promise<number> {
  if (!["text", "json", "ndjson"].includes(rawOpts.output)) {
    emitCommandError("text", "Invalid maximum attempts, debounce interval or output format");
    return 2;
  }
  const repoRoot = resolve(rawOpts.repo);
  if (!existsSync(repoRoot) || !statSync(repoRoot).isDirectory()) {
    emitCommandError(rawOpts.output, `Error: invalid repo path: ${repoRoot}`);
    return 2;
  }

  let uncommitted = false;
  if (!rawOpts.dryRun && rawOpts.output === "text") {
    const preSnap = snapshot(repoRoot);
    uncommitted = preSnap.branch !== null && !preSnap.clean;
  }

  const fileConfigOrCode = loadConfigSafe(repoRoot, rawOpts.output);
  if (fileConfigOrCode === 2) return 2;
  const fileConfig = fileConfigOrCode;

  // Explicit --agent-cmd takes precedence over .pulse.yml default agent when no positional agent is given.
  const agent = rawOpts.agent || (rawOpts.agentCmd ? "custom" : fileConfig?.agent || "claude");
  const opts = resolveOptions({ ...rawOpts, agent }, fileConfig);

  let driver: AgentDriver | null;
  try {
    driver = resolveRunDriver(opts, fileConfig);
  } catch (err) {
    emitCommandError(opts.output, err instanceof Error ? err.message : String(err));
    return 2;
  }
  if (!driver) {
    emitCommandError(
      opts.output,
      `Unknown agent: ${opts.agent}. Valid: ${listConfiguredAgents(fileConfig).join(", ")} or pass --agent-cmd`,
    );
    return 2;
  }
  opts.agent = driver.name;
  if (!validOptions(opts, repoRoot)) return 2;
  return runParsedJobs(opts, repoRoot, driver, uncommitted);
}

async function runParsedJobs(
  opts: ResolvedOptions,
  repoRoot: string,
  driver: AgentDriver,
  uncommitted: boolean,
) {
  if (!opts.dryRun && opts.commit && opts.maxAttempts > 1 && !pulseStateIgnored(repoRoot)) {
    emitCommandError(
      opts.output,
      "Automatic commits require untracked, ignored .pulse/ and .pulse.lock. Check your Git ignore rules first.",
    );
    return 2;
  }
  const allJobs = await parseJobs(repoRoot, opts.output);
  if (allJobs === 2) return 2;
  if (!allJobs.length) {
    if (uncommitted) printUncommittedNotice();
    if (opts.dryRun) {
      printDryRun([], opts);
      return 0;
    }
    const reason = "No CI configuration or jobs found";
    if (opts.output === "ndjson") {
      emitNdjsonEvent({
        schema_version: PROTOCOL_SCHEMA_VERSION,
        type: "no_jobs",
        timestamp: new Date().toISOString(),
        agent: driver.name,
        reason,
      });
    } else if (opts.output === "json") {
      console.log(
        formatValidatedJson(RunNoJobsOutputSchema, {
          schema_version: PROTOCOL_SCHEMA_VERSION,
          agent: driver.name,
          overall_status: "failed",
          jobs: [],
          reason,
        }),
      );
    } else console.log(reason);
    return 2;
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
  // R39: Store run lock and its temp/reclaim siblings inside .pulse/ so repoRoot stays git-clean.
  const lock = opts.dryRun
    ? null
    : new PulseLock(repoRoot, {
        inStateDir: true,
        registerSignals: false,
        onError: (err) => controller.abort(err),
      });
  if (!acquireWatchLock(lock, opts.output)) return 2;
  const release = () => lock?.release();
  process.on("exit", release);
  for (const [name, fn] of Object.entries(handlers)) process.on(name, fn);
  try {
    const headless = opts.dryRun || opts.output === "json" || opts.output === "ndjson";
    const getSignalCode = () => signalCode ?? 130;
    const isSignalInterrupted = () => signalCode !== undefined;
    const code = headless
      ? await runHeadless(
          opts,
          repoRoot,
          driver,
          allJobs,
          controller.signal,
          lock,
          getSignalCode,
          isSignalInterrupted,
        )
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

function acquireWatchLock(lock: PulseLock | null, output: string): boolean {
  try {
    lock?.acquire();
    return true;
  } catch (error) {
    if (!(error instanceof LockAcquireError)) throw error;
    emitCommandError(output, `Pulse watch: ${error.message}`);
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
    ui.setLoading("Selecting jobs...", 2);
    const jobs = await selectJobs(currentJobs, opts, repoRoot, signal);
    if (signal.aborted) break;
    lock?.assertHeld();
    ui.setLoading("Ready.", 3);
    lastExitCode = await runUiJobs(ui, opts, repoRoot, driver, jobs, signal, lock);
    if (signal.aborted) break;
    // R64: Capture watch baseline AFTER the run completes so fixer edits / CI artifacts do not self-trigger.
    const baseline = opts.watch ? await fileSnapshotAsync(repoRoot, signal) : undefined;
    if (signal.aborted) break;
    if ((await waitForRerun(ui, opts, repoRoot, signal, baseline)) !== "rerun") break;
    const freshJobs = await parseJobs(repoRoot, opts.output);
    if (freshJobs === 2 || !freshJobs.length) return 2;
    currentJobs = freshJobs;
  }
  return lastExitCode;
}
