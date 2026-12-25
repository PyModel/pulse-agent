// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { StyledText, bold, dim, fg, t } from "@opentui/core";
import { redact } from "../../util.js";
import type { CommitPushReason } from "../models.js";
import { type JobState, buildStatusText } from "./state.js";

export { buildStatusText };

export const cGreen = "#34D399";
export const cRed = "#F87171";
export const cBlue = "#82AAFF";
export const cCyan = "#7AA2F7";
export const cPurple = "#C792EA";
export const cOrange = "#FBBF24";

const PIPELINE_STEPS = ["Detect", "Parse", "Classify", "Execute", "Fix", "Commit", "Done"];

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

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const ZERO_WIDTH_RE = /^[\p{Cc}\p{Mn}\p{Me}\p{Cf}]+$/u;
const EMOJI_WIDE_RE = /\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|\u20E3/u;
const REGIONAL_PAIR_RE = /^[\u{1F1E6}-\u{1F1FF}]{2}$/u;
const PRINTABLE_ASCII_RE = /^[ -~]*$/;

const WIDE_RANGES: readonly [number, number][] = [
  [0x1100, 0x115f],
  [0x2329, 0x232a],
  [0x2e80, 0x303e],
  [0x3040, 0x3247],
  [0x3250, 0x4dbf],
  [0x4e00, 0xa4c6],
  [0xa960, 0xa97c],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6b],
  [0xff01, 0xff60],
  [0xffe0, 0xffe6],
  [0x1b000, 0x1b001],
  [0x1f200, 0x1f251],
  [0x20000, 0x3fffd],
];

function isEastAsianWide(cp: number): boolean {
  return WIDE_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi);
}

function graphemeWidth(segment: string): number {
  if (!segment || ZERO_WIDTH_RE.test(segment)) return 0;
  if (EMOJI_WIDE_RE.test(segment) || REGIONAL_PAIR_RE.test(segment)) return 2;
  const cp = segment.codePointAt(0);
  if (cp === undefined) return 0;
  return isEastAsianWide(cp) ? 2 : 1;
}

export function sanitizeUiText(s: string): string {
  const stripped = s
    .replace(/\r\n/g, "\n")
    .replace(OSC_RE, "")
    .replace(DCS_ST_RE, "")
    .replace(CSI_RE, "")
    .replace(ESC_SEQ_RE, "")
    .replace(CTRL_RE, (ch) => (ch === "\n" || ch === "\t" ? ch : ""));
  return redact(stripped);
}

function sanitizeInline(s: string): string {
  return sanitizeUiText(s).replace(/[\n\t]+/g, " ");
}

export function displayWidth(s: string): number {
  if (!s) return 0;
  if (PRINTABLE_ASCII_RE.test(s)) return s.length;
  let width = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(s)) {
    width += graphemeWidth(segment);
  }
  return width;
}

export function styledLine(width: number): StyledText {
  const safeWidth = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
  return t`${dim("\u2500".repeat(safeWidth))}`;
}

export function styledProgressBar(pct: number, width: number, color: string): StyledText {
  const safePct = Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : 0;
  const safeWidth = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
  const filled = Math.min(safeWidth, Math.max(0, Math.round((safePct / 100) * safeWidth)));
  const bar = "\u2588".repeat(filled) + "\u2591".repeat(safeWidth - filled);
  return t`${fg(color)(bar)}`;
}

export function formatElapsed(ms: number): string {
  const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const s = Math.floor(safeMs / 1000);
  const m = Math.floor(s / 60);
  const tenth = Math.floor((safeMs % 1000) / 100);
  return m > 0 ? `${m}:${(s % 60).toString().padStart(2, "0")}.${tenth}` : `${s}.${tenth}s`;
}

export function pad(s: string, n: number): string {
  const target = Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
  if (target === 0) return "";
  if (PRINTABLE_ASCII_RE.test(s)) {
    return s.length >= target ? s.slice(0, target) : s + " ".repeat(target - s.length);
  }
  let out = "";
  let width = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(s)) {
    const w = graphemeWidth(segment);
    if (width + w > target) break;
    out += segment;
    width += w;
  }
  return width < target ? out + " ".repeat(target - width) : out;
}

function resolvePipelineStyle(maxWidth?: number): "ultra" | "compact" | "tight" | "full" {
  if (maxWidth === undefined || !Number.isFinite(maxWidth) || maxWidth >= 86) return "full";
  if (maxWidth >= 78) return "tight";
  if (maxWidth >= 48) return "compact";
  return "ultra";
}

function formatPipelineStep(
  name: string,
  index: number,
  activeStep: number,
  isLast: boolean,
  style: "full" | "tight" | "compact",
): ReturnType<typeof bold> {
  const token = style === "compact" ? name : style === "tight" ? `[${name}]` : `[ ${name} ]`;
  if (index < activeStep || (index === activeStep && isLast)) return fg(cGreen)(bold(token));
  if (index === activeStep) return fg(cCyan)(bold(token));
  return dim(token);
}

export function buildPipelineText(step: number, maxWidth?: number): StyledText {
  const clampedStep = Number.isFinite(step)
    ? Math.min(PIPELINE_STEPS.length - 1, Math.max(0, Math.floor(step)))
    : 0;
  const isLast = clampedStep >= PIPELINE_STEPS.length - 1;
  const style = resolvePipelineStyle(maxWidth);

  if (style === "ultra") {
    const name = PIPELINE_STEPS[clampedStep] ?? "Detect";
    return new StyledText([
      fg(isLast ? cGreen : cCyan)(
        bold(`Step ${clampedStep + 1}/${PIPELINE_STEPS.length}: ${name}`),
      ),
    ]);
  }

  const sep = style === "compact" ? "\u2192" : " \u2192 ";
  const parts: ReturnType<typeof bold>[] = [];
  for (let i = 0; i < PIPELINE_STEPS.length; i++) {
    parts.push(formatPipelineStep(PIPELINE_STEPS[i] ?? "", i, clampedStep, isLast, style));
    if (i < PIPELINE_STEPS.length - 1) {
      const doneEdge = i < clampedStep || (i < clampedStep + 1 && isLast);
      parts.push(doneEdge ? fg(cGreen)(sep) : dim(sep));
    }
  }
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
    case "not_run":
      return [" ABORT", cOrange];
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
    case "not_run":
      return [fg(cOrange)("! "), fg(cOrange)(padded)];
    default:
      return [dim(pad(label.trim(), 8))];
  }
}

export function buildJobRow(
  j: JobState,
  spinnerFrame: string,
  nameWidth = 24,
  stageWidth = 18,
): StyledText {
  const isSkip = j.status === "skipped";
  const info = sanitizeInline(buildJobInfo(j));
  const safeName = sanitizeInline(j.name);
  const safeStage = sanitizeInline(j.stage);
  const chunks: ReturnType<typeof bold>[] = [
    ...buildStatusChunks(j.status, spinnerFrame),
    isSkip ? dim(pad(safeName, nameWidth)) : bold(pad(safeName, nameWidth)),
  ];
  if (stageWidth > 0) {
    chunks.push(
      isSkip
        ? dim(pad(safeStage, stageWidth))
        : { __isChunk: true as const, text: pad(safeStage, stageWidth) },
    );
  }
  chunks.push(
    { __isChunk: true as const, text: "  " },
    isSkip ? dim(info) : { __isChunk: true as const, text: info },
  );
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
