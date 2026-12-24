// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { StyledText, bold, dim, fg, t } from "@opentui/core";
import type { CommitPushReason } from "../models.js";
import type { AppState, JobState } from "./state.js";

export const cGreen = "#34D399";
export const cRed = "#F87171";
export const cBlue = "#82AAFF";
export const cCyan = "#7AA2F7";
export const cPurple = "#C792EA";
export const cOrange = "#FBBF24";

const PIPELINE_STEPS = ["Detect", "Parse", "Classify", "Execute", "Fix", "Commit", "Done"];

export function styledLine(width: number): StyledText {
  return t`${dim("\u2500".repeat(width))}`;
}

export function styledProgressBar(pct: number, width: number, color: string): StyledText {
  const filled = Math.round((pct / 100) * width);
  const bar = "\u2588".repeat(filled) + "\u2591".repeat(width - filled);
  return t`${fg(color)(bar)}`;
}

export function formatElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const tenth = Math.floor((ms % 1000) / 100);
  return m > 0 ? `${m}:${(s % 60).toString().padStart(2, "0")}.${tenth}` : `${s}.${tenth}s`;
}

export function pad(s: string, n: number): string {
  return s.length >= n ? s.slice(0, n) : s + " ".repeat(n - s.length);
}

export function buildPipelineText(step: number): StyledText {
  const isLast = step >= PIPELINE_STEPS.length - 1;
  const parts: ReturnType<typeof bold>[] = [];
  PIPELINE_STEPS.forEach((name, i) => {
    if (i < step || (i === step && isLast)) {
      parts.push(fg(cGreen)(bold(`[ ${name} ]`)));
    } else if (i === step) {
      parts.push(fg(cCyan)(bold(`[ ${name} ]`)));
    } else {
      parts.push(dim(`[ ${name} ]`));
    }
    if (i < PIPELINE_STEPS.length - 1) {
      parts.push(i < step || (i < step + 1 && isLast) ? fg(cGreen)(" \u2192 ") : dim(" \u2192 "));
    }
  });
  return new StyledText(parts);
}

function buildJobInfo(j: JobState): string {
  const isActive = j.status === "running" || j.status === "fixing";
  const isPassed = j.status === "passed";
  const isFailed = j.status === "escalated" || j.status === "failed";
  if (isActive && j.maxAttempts > 1) return `attempt ${j.attempts}/${j.maxAttempts}`;
  if (isPassed && j.duration !== null) {
    const base = `${j.duration.toFixed(1)}s`;
    return j.attempts > 1 ? `${base} (${j.attempts} attempts)` : base;
  }
  if (isFailed && j.duration !== null) return `${j.duration.toFixed(1)}s (${j.attempts} attempts)`;
  if (j.status === "skipped") return j.skipReason?.includes("infra") ? "infra" : "skipped";
  return "";
}

function statusLabel(s: string): [string, string] {
  switch (s) {
    case "passed":
      return [" PASS", cGreen];
    case "escalated":
    case "failed":
      return [" FAIL", cRed];
    case "running":
      return ["  RUN", cBlue];
    case "fixing":
      return ["  FIX", cPurple];
    case "skipped":
      return [" SKIP", ""];
    case "pending":
      return [" WAIT", ""];
    default:
      return ["   --", ""];
  }
}

function buildStatusChunks(status: string, spinnerFrame: string): ReturnType<typeof bold>[] {
  const [label, color] = statusLabel(status);
  const padded = pad(label.trim(), 6);
  switch (status) {
    case "running":
    case "fixing":
      return [fg(color)(`${spinnerFrame} `), fg(color)(padded)];
    case "passed":
      return [fg(cGreen)("\u2713 "), fg(cGreen)(padded)];
    case "escalated":
    case "failed":
      return [fg(cRed)("\u2717 "), fg(cRed)(padded)];
    case "skipped":
      return [dim(`\u00bb ${padded}`)];
    default:
      return [dim(pad(label.trim(), 8))];
  }
}

export function buildJobRow(j: JobState, spinnerFrame: string): StyledText {
  const isSkip = j.status === "skipped";
  const info = buildJobInfo(j);
  const chunks: ReturnType<typeof bold>[] = [
    ...buildStatusChunks(j.status, spinnerFrame),
    isSkip ? dim(pad(j.name, 24)) : bold(pad(j.name, 24)),
    isSkip ? dim(pad(j.stage, 18)) : { __isChunk: true as const, text: pad(j.stage, 18) },
    { __isChunk: true as const, text: "  " },
    isSkip ? dim(info) : { __isChunk: true as const, text: info },
  ];
  return new StyledText(chunks);
}

export function commitSkipMessage(reason?: CommitPushReason): string | null {
  switch (reason) {
    case "dirty_pre_run":
      return "skipped commit: uncommitted changes present before run";
    case "run_failed":
      return "skipped commit: run failed";
    case "no_fixed_jobs":
      return "no commit: no fixes applied";
    case "nothing_staged":
      return "skipped commit: nothing staged";
    case "commit_failed":
      return "commit failed";
    default:
      return null;
  }
}

export function buildStatusText(
  isRunning: boolean,
  isDone: boolean,
  allPassed: boolean,
  report: AppState["lastReport"],
): string {
  if (allPassed && report) return `PULSE - All ${report.passed} jobs passed`;
  if (isDone && report) return `PULSE - ${report.failed} failed, ${report.passed} passed`;
  if (isRunning) return "PULSE - Running";
  return "PULSE";
}
