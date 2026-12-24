// SPDX-License-Identifier: MIT
// Pure Node.js plain-text runner and watch loop (zero @opentui/core or bun:ffi imports).
import type { AgentDriver } from "../../drivers/types.js";
import type { CIJob, CommitPushReason, RunReport } from "../models.js";
import { Runner, type RunnerCallback } from "../runner.js";
import { AbortedError, type PulseLock, fileSnapshot, waitForChangeThenIdle } from "../watcher.js";

export interface PlainRunHooks {
  agent: string;
  maxAttempts: number;
  failFast: boolean;
  watch: boolean;
  debounce: number;
  selectJobs: (jobs: CIJob[], signal: AbortSignal) => Promise<CIJob[]>;
  parseJobs: () => Promise<CIJob[] | 2>;
  executeAttempt: (
    jobs: CIJob[],
    driver: AgentDriver,
    callback: RunnerCallback,
    signal: AbortSignal,
  ) => Promise<{
    report: RunReport;
    sha: string | null;
    pushed: boolean;
    reason: CommitPushReason;
    exitCode: number;
  }>;
}

function createPlainCallback(): RunnerCallback {
  return {
    jobStarted(jobName, attempt, maxAttempts) {
      const suffix = maxAttempts > 1 ? ` (attempt ${attempt}/${maxAttempts})` : "";
      process.stdout.write(`  \u25b6 ${jobName}${suffix}\n`);
    },
    jobLogUpdate() {},
    jobFinished(jobName, result) {
      if (result.status === "passed") {
        const tag = result.filesModified ? "FIXED" : "PASS";
        process.stdout.write(`  \u2713 ${tag}  ${jobName}\n`);
      } else if (result.status === "skipped" || result.status === "not_run") {
        process.stdout.write(
          `  \u23ed SKIP  ${jobName}${result.skipReason ? ` (${result.skipReason})` : ""}\n`,
        );
      } else {
        process.stdout.write(`  \u2717 FAIL  ${jobName}\n`);
      }
    },
    driverStarted(jobName, driverName) {
      process.stdout.write(`  \u270e ${driverName} repairing ${jobName}...\n`);
    },
    driverLogUpdate() {},
  };
}

export async function runPlainTextLoop(
  repoRoot: string,
  driver: AgentDriver,
  allJobs: CIJob[],
  uncommitted: boolean,
  signal: AbortSignal,
  lock: PulseLock | null,
  hooks: PlainRunHooks,
): Promise<number> {
  if (uncommitted) {
    console.error(
      "pulse: uncommitted changes present in working tree; auto-commit will be skipped for this run",
    );
  }
  const cb = createPlainCallback();
  let currentJobs = allJobs;
  let lastExitCode = 130;

  while (!signal.aborted) {
    const baseline = hooks.watch ? fileSnapshot(repoRoot) : undefined;
    const jobs = await hooks.selectJobs(currentJobs, signal);
    if (signal.aborted) return 130;
    lock?.assertHeld();

    process.stdout.write(
      `pulse run (${hooks.agent}): ${jobs.filter((j) => !j.skipReason).length} runnable\n`,
    );
    const outcome = await hooks.executeAttempt(jobs, driver, cb, signal);
    if (signal.aborted) return 130;
    lastExitCode = outcome.exitCode;
    process.stdout.write(
      `pulse run: ${outcome.report.overallStatus.toUpperCase()}${outcome.sha ? ` (commit ${outcome.sha.slice(0, 8)})` : ""}\n`,
    );

    if (!hooks.watch) return lastExitCode;

    process.stdout.write(`pulse watch: waiting for changes (debounce ${hooks.debounce}s)...\n`);
    try {
      await waitForChangeThenIdle(repoRoot, { debounceSeconds: hooks.debounce }, signal, baseline);
    } catch (err) {
      if (err instanceof AbortedError && signal.aborted) return 130;
      throw err;
    }
    const freshJobs = await hooks.parseJobs();
    if (freshJobs === 2 || !freshJobs.length) return 2;
    currentJobs = freshJobs;
  }
  return lastExitCode;
}

export function createPlainRunner(
  repoRoot: string,
  driver: AgentDriver,
  maxAttempts: number,
  failFast: boolean,
  cb: RunnerCallback,
): Runner {
  return new Runner(repoRoot, driver, { maxAttempts, failFast }, undefined, cb);
}
