// SPDX-License-Identifier: MIT
// Pure Node.js plain-text runner and watch loop (zero @opentui/core or bun:ffi imports).
import type { AgentDriver } from "../../drivers/types.js";
import { redact } from "../../util.js";
import type { CIJob, CommitPushReason, RunReport } from "../models.js";
import { Runner, type RunnerCallback } from "../runner.js";
import { AbortedError, type PulseLock, fileSnapshot, waitForChangeThenIdle } from "../watcher.js";

const ERROR_TAIL_MAX_LINES = 15;
const ERROR_TAIL_MAX_CHARS = 1_500;

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const OSC_RE = new RegExp(
  `${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}\\][^${BEL}${ESC}\\n]*$|\\u009d[^\\u009c\\n]*(?:\\u009c|$)`,
  "gm",
);
const DCS_ST_RE = new RegExp(`${ESC}[PX^_][\\s\\S]*?(?:${ESC}\\\\|$)`, "g");
const CSI_RE = new RegExp(`(?:${ESC}\\[|\\u009b)[0-?]*[ -/]*[@-~]`, "g");
const ESC_SEQ_RE = new RegExp(`${ESC}(?:[ -/]+[@-~]|[@-Z\\\\-_])`, "g");
const CTRL_RE = /\p{Cc}/gu;

export function sanitizePlainText(text: string): string {
  const stripped = text
    .replace(/\r\n/g, "\n")
    .replace(OSC_RE, "")
    .replace(DCS_ST_RE, "")
    .replace(CSI_RE, "")
    .replace(ESC_SEQ_RE, "")
    .replace(CTRL_RE, (ch) => (ch === "\n" || ch === "\t" ? ch : ""));
  return redact(stripped);
}

export function formatPlainErrorTail(errorLog: string): string {
  const cleaned = sanitizePlainText(errorLog).trimEnd();
  if (!cleaned) return "";
  const tailed = cleaned.split("\n").slice(-ERROR_TAIL_MAX_LINES).join("\n");
  return tailed.length > ERROR_TAIL_MAX_CHARS ? tailed.slice(-ERROR_TAIL_MAX_CHARS) : tailed;
}

export function formatPlainRunSummary(outcome: {
  report: Pick<RunReport, "overallStatus">;
  sha: string | null;
  pushed: boolean;
  reason: CommitPushReason;
}): string {
  const status = outcome.report.overallStatus.toUpperCase();
  const details: string[] = [];
  if (outcome.reason === "commit_failed") {
    details.push("commit_failed");
  } else if (outcome.sha) {
    details.push(`commit ${outcome.sha.slice(0, 8)}`);
    if (outcome.pushed) {
      details.push("pushed");
    } else if (outcome.reason === "push_failed") {
      details.push("push_failed");
    }
  } else if (outcome.reason === "push_failed") {
    details.push("push_failed");
  } else if (
    outcome.reason === "dirty_pre_run" ||
    outcome.reason === "nothing_staged" ||
    outcome.reason === "no_fixed_jobs"
  ) {
    details.push(outcome.reason);
  }
  return details.length > 0
    ? `pulse run: ${status} (${details.join(", ")})`
    : `pulse run: ${status}`;
}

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

function writeFailureTail(errorLog: string): void {
  const tail = formatPlainErrorTail(errorLog);
  if (!tail) return;
  for (const line of tail.split("\n")) {
    process.stdout.write(`    ${line}\n`);
  }
}

export function createPlainCallback(): RunnerCallback {
  return {
    jobStarted(jobName, attempt, maxAttempts) {
      const suffix = maxAttempts > 1 ? ` (attempt ${attempt}/${maxAttempts})` : "";
      process.stdout.write(`  \u25b6 ${sanitizePlainText(jobName)}${suffix}\n`);
    },
    jobLogUpdate() {},
    jobFinished(jobName, result) {
      const safeName = sanitizePlainText(jobName);
      if (result.status === "passed") {
        const tag = result.filesModified ? "FIXED" : "PASS";
        process.stdout.write(`  \u2713 ${tag}  ${safeName}\n`);
        return;
      }
      if (result.status === "skipped" || result.status === "not_run") {
        const reason = result.skipReason ? ` (${sanitizePlainText(result.skipReason)})` : "";
        process.stdout.write(`  \u23ed SKIP  ${safeName}${reason}\n`);
        return;
      }
      process.stdout.write(`  \u2717 FAIL  ${safeName}\n`);
      writeFailureTail(result.errorLog);
    },
    driverStarted(jobName, driverName) {
      process.stdout.write(
        `  \u270e ${sanitizePlainText(driverName)} repairing ${sanitizePlainText(jobName)}...\n`,
      );
    },
    driverLogUpdate() {},
  };
}

async function waitForNextPlainWatch(
  repoRoot: string,
  debounce: number,
  signal: AbortSignal,
  parseJobs: () => Promise<CIJob[] | 2>,
): Promise<CIJob[] | 2 | 130> {
  // Capture baseline AFTER execution so fixes or CI artifacts from this run never self-trigger.
  const baseline = fileSnapshot(repoRoot);
  process.stdout.write(`pulse watch: waiting for changes (debounce ${debounce}s)...\n`);
  try {
    await waitForChangeThenIdle(repoRoot, { debounceSeconds: debounce }, signal, baseline);
  } catch (err) {
    if (err instanceof AbortedError && signal.aborted) return 130;
    throw err;
  }
  const freshJobs = await parseJobs();
  if (freshJobs === 2 || !freshJobs.length) return 2;
  return freshJobs;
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
    const jobs = await hooks.selectJobs(currentJobs, signal);
    if (signal.aborted) return 130;
    lock?.assertHeld();

    process.stdout.write(
      `pulse run (${sanitizePlainText(hooks.agent)}): ${jobs.filter((j) => !j.skipReason).length} runnable\n`,
    );
    const outcome = await hooks.executeAttempt(jobs, driver, cb, signal);
    if (signal.aborted) return 130;
    lastExitCode = outcome.exitCode;
    process.stdout.write(`${formatPlainRunSummary(outcome)}\n`);

    if (!hooks.watch) return lastExitCode;

    const next = await waitForNextPlainWatch(repoRoot, hooks.debounce, signal, hooks.parseJobs);
    if (next === 130 || next === 2) return next;
    currentJobs = next;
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
