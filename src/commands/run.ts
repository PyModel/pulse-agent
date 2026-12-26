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
import { Runner } from "../core/runner.js";
import { createPlainRunner, runPlainTextLoop } from "../core/ui/plain-runner.js";
import { LockAcquireError, PulseLock } from "../core/watcher.js";
import { createDriver, listConfiguredAgents, resolveDriverSpec } from "../drivers/registry.js";
import type { AgentDriver } from "../drivers/types.js";
import { redact } from "../util.js";
import { bindSignalAbort } from "./cli-util.js";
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

function parseJobs(repoRoot: string, output: string): CIJob[] | 2 {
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
): Promise<Record<string, string>> {
  let classifications = loadCache(repoRoot, allJobs);
  if (!classifications) {
    if (opts.output === "text") console.error(`PULSE: classifying jobs with ${opts.agent}...`);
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
    if (!classifications) {
      throw new Error("Job classification unavailable. Specify trusted local jobs with --jobs.");
    }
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
  const filterCfg = { only: opts.jobs, exclude: opts.excludeJobs };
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
  return createDriver(opts.agent, fileConfig, opts.agentCmd, { trustRepoAgents: true });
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

  let fileConfig: PulseConfig | null;
  try {
    fileConfig = loadConfig(repoRoot);
  } catch (err) {
    if (err instanceof ConfigError) {
      emitCommandError(rawOpts.output, err.message);
      return 2;
    }
    throw err;
  }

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

  if (!opts.dryRun && opts.commit && opts.maxAttempts > 1 && !pulseStateIgnored(repoRoot)) {
    emitCommandError(
      opts.output,
      "Automatic commits require untracked, ignored .pulse/ and .pulse.lock. Check your Git ignore rules first.",
    );
    return 2;
  }
  const allJobs = parseJobs(repoRoot, opts.output);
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
): Promise<number> {
  const controller = new AbortController();
  const { getSignalCode, unbind } = bindSignalAbort(controller);
  const lock = opts.dryRun
    ? null
    : new PulseLock(repoRoot, {
        inStateDir: true,
        registerSignals: false,
        onError: (err) => controller.abort(err),
      });
  try {
    lock?.acquire();
  } catch (error) {
    unbind();
    if (!(error instanceof LockAcquireError)) throw error;
    emitCommandError(opts.output, `Pulse watch: ${error.message}`);
    return 2;
  }
  const release = () => lock?.release();
  process.on("exit", release);
  try {
    const headless = opts.dryRun || opts.output === "json" || opts.output === "ndjson";
    const code = headless
      ? await runHeadless(
          opts,
          repoRoot,
          driver,
          allJobs,
          controller.signal,
          lock,
          () => getSignalCode() ?? 130,
          () => getSignalCode() !== undefined,
        )
      : await runPlainTextLoop(repoRoot, driver, allJobs, uncommitted, controller.signal, lock, {
          agent: driver.name,
          maxAttempts: opts.maxAttempts,
          failFast: opts.failFast,
          watch: opts.watch,
          debounce: opts.debounce,
          selectJobs: (jobs, sig) => selectJobs(jobs, opts, repoRoot, sig),
          parseJobs: async () => parseJobs(repoRoot, opts.output),
          executeAttempt: async (jobs, drv, cb, sig) => {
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
            const report = await runner.run(jobs, false, sig);
            if (sig.aborted) {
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
    const reason = controller.signal.reason;
    const signalCode = getSignalCode();
    if (signalCode === undefined && reason instanceof Error && reason.name !== "AbortError") {
      throw reason;
    }
    return signalCode ?? code;
  } catch (error) {
    const signalCode = getSignalCode();
    if (
      error === controller.signal.reason &&
      (signalCode !== undefined || (error instanceof Error && error.name === "AbortError"))
    ) {
      return signalCode ?? 130;
    }
    throw error;
  } finally {
    unbind();
    process.off("exit", release);
    release();
  }
}
