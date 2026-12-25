// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import type { CIJob, CommitPushReason, JobResult, RunReport } from "../models.js";

const SPINNER_FRAMES = [
  "\u280B",
  "\u2819",
  "\u2839",
  "\u2838",
  "\u283C",
  "\u2834",
  "\u2826",
  "\u2827",
  "\u2807",
  "\u280F",
];

export class Spinner {
  private idx = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  get frame(): string {
    return SPINNER_FRAMES[this.idx % SPINNER_FRAMES.length] ?? "";
  }

  tick(): void {
    this.idx = (this.idx + 1) % SPINNER_FRAMES.length;
  }

  start(onTick: () => void): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick();
      onTick();
    }, 80);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export interface JobState {
  name: string;
  stage: string;
  status: string;
  skipReason: string | null;
  startTime: number | null;
  duration: number | null;
  attempts: number;
  maxAttempts: number;
  errorLog: string;
}

export interface FixingState {
  label: string;
  driver: string;
  log: string;
}

export type Phase = "welcome" | "running" | "done";

export interface AppState {
  jobs: JobState[];
  fixing: FixingState | null;
  startTime: number;
  phase: Phase;
  runCount: number;
  lastReport: {
    passed: number;
    failed: number;
    aborted: number;
    overallStatus: RunReport["overallStatus"];
    fixed: string[];
    elapsed: number;
    commitSha: string | null;
    pushed: boolean;
    reason?: CommitPushReason;
  } | null;
}

export class TuiState {
  state: AppState;
  loadingMsg = "Detecting CI configuration...";
  notice = "";
  pipelineStep = 0;
  onRerun: (() => void) | null = null;
  onQuit: (() => void) | null = null;
  onAbort: (() => void) | null = null;

  constructor() {
    this.state = {
      jobs: [],
      fixing: null,
      startTime: performance.now(),
      phase: "welcome",
      runCount: 0,
      lastReport: null,
    };
  }

  initJobs(jobs: CIJob[]) {
    this.state = {
      ...this.state,
      jobs: jobs.map((j) => ({
        name: j.name,
        stage: j.stage,
        status: j.skipReason ? "skipped" : "pending",
        skipReason: j.skipReason,
        startTime: null,
        duration: null,
        attempts: 0,
        maxAttempts: 1,
        errorLog: "",
      })),
      fixing: null,
      startTime: performance.now(),
      phase: "running",
      runCount: this.state.runCount + 1,
    };
    this.pipelineStep = 3;
  }

  jobStarted(name: string, attempt: number, maxAttempts: number) {
    this.pipelineStep = 3;
    this.state = {
      ...this.state,
      fixing: null,
      jobs: this.state.jobs.map((j) =>
        j.name === name
          ? {
              ...j,
              status: "running",
              startTime: performance.now(),
              attempts: attempt,
              maxAttempts,
            }
          : j,
      ),
    };
  }

  jobFinished(name: string, result: JobResult) {
    this.state = {
      ...this.state,
      jobs: this.state.jobs.map((j) =>
        j.name === name
          ? {
              ...j,
              status: result.status,
              attempts: result.attempts,
              duration:
                j.startTime !== null ? Math.max(0, (performance.now() - j.startTime) / 1000) : null,
              errorLog: result.errorLog,
            }
          : j,
      ),
    };
  }

  driverStarted(name: string, driverName: string, jobNames?: string[]) {
    this.pipelineStep = 4;
    let names: Set<string>;
    if (jobNames && jobNames.length > 0) {
      names = new Set(jobNames);
    } else if (this.state.jobs.some((j) => j.name === name)) {
      names = new Set([name]);
    } else {
      names = new Set(
        name
          .split(",")
          .map((n) => n.trim())
          .filter(Boolean),
      );
    }
    this.state = {
      ...this.state,
      fixing: { label: name, driver: driverName, log: "" },
      jobs: this.state.jobs.map((j) => (names.has(j.name) ? { ...j, status: "fixing" } : j)),
    };
  }

  driverLogUpdate(name: string, log: string) {
    if (this.state.fixing?.label === name) {
      this.state = { ...this.state, fixing: { ...this.state.fixing, log } };
    }
  }

  markDone(
    report: RunReport,
    commitSha: string | null,
    pushed: boolean,
    reason?: CommitPushReason,
  ) {
    const passed = report.jobs.filter((j) => j.status === "passed").length;
    const failed = report.jobs.filter(
      (j) => j.status === "escalated" || j.status === "failed",
    ).length;
    const aborted = report.jobs.filter((j) => j.status === "not_run").length;
    const elapsed = Math.max(0, (performance.now() - this.state.startTime) / 1000);
    this.pipelineStep = 6;
    this.state = {
      ...this.state,
      phase: "done",
      fixing: null,
      lastReport: {
        passed,
        failed,
        aborted,
        overallStatus: report.overallStatus,
        fixed: report.fixedJobs,
        elapsed,
        commitSha,
        pushed,
        reason,
      },
    };
  }
}

export function buildStatusText(
  isRunning: boolean,
  isDone: boolean,
  allPassed: boolean,
  report: AppState["lastReport"],
): string {
  if (allPassed && report) return `PULSE - All ${report.passed} jobs passed`;
  if (isDone && report) {
    if (report.failed === 0 && report.aborted > 0) {
      return `PULSE - Aborted (${report.passed} passed, ${report.aborted} not run)`;
    }
    if (report.aborted > 0) {
      return `PULSE - ${report.failed} failed, ${report.aborted} aborted, ${report.passed} passed`;
    }
    return `PULSE - ${report.failed} failed, ${report.passed} passed`;
  }
  if (isRunning) return "PULSE - Running";
  return "PULSE";
}
