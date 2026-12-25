// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { type HistoryEntry, type HistoryStatus, readHistory } from "../core/history.js";
import {
  HistoryOutputSchema,
  PROTOCOL_SCHEMA_VERSION,
  emitCommandError,
  formatValidatedJson,
} from "../core/protocol.js";
import { stripTerminalControl } from "../util.js";

export interface HistoryOptions {
  repo: string;
  job?: string;
  limit: number;
  output: string;
}

const cGreen = "52;211;153";
const cRed = "248;113;113";
const cBlue = "130;170;255";
const cCyan = "122;162;247";
const cPurple = "199;146;234";
const cOrange = "251;191;36";

export function shouldUseAnsiColor(
  env: NodeJS.ProcessEnv = process.env,
  isTTY = Boolean(process.stdout.isTTY),
): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "0" && env.FORCE_COLOR !== "") {
    return true;
  }
  return isTTY;
}

function makePalette(color: boolean) {
  return {
    fg: (rgb: string, text: string) => (color ? `\x1b[38;2;${rgb}m${text}\x1b[0m` : text),
    bold: (text: string) => (color ? `\x1b[1m${text}\x1b[22m` : text),
    dim: (text: string) => (color ? `\x1b[2m${text}\x1b[22m` : text),
  };
}

type Palette = ReturnType<typeof makePalette>;

function pad(s: string, n: number): string {
  return s.length >= n ? s.slice(0, n) : s + " ".repeat(n - s.length);
}

// Block banner spelling PULSE (P U L S E)
export const PULSE_LOGO = [
  "█▀█ █ █ █   █▀▀ █▀▀",
  "█▀▀ █ █ █   ▀▀█ █▀▀",
  "▀   ▀▀▀ ▀▀▀ ▀▀▀ ▀▀▀",
] as const;

interface HeaderStats {
  agent: string | null;
  repo: string;
  streaks: number;
  runs: number;
  jobs: number;
  fixed: number;
  escalated: number;
}

function renderHeader(stats: HeaderStats, p: Palette): string {
  const logo = PULSE_LOGO.map((l) => `  ${p.fg(cCyan, l)}`).join("\n");
  const parts: string[] = [];
  if (stats.agent) parts.push(`${p.dim("Agent:")} ${p.fg(cBlue, p.bold(stats.agent))}`);
  parts.push(`${p.dim("Repo:")} ${p.fg(cCyan, p.bold(stats.repo))}`);
  parts.push(`${p.dim("Runs:")} ${p.fg(cPurple, `#${stats.runs}`)}`);
  parts.push(`${p.dim("Streaks:")} ${p.fg(cCyan, String(stats.streaks))}`);
  parts.push(`${p.dim("Jobs:")} ${p.fg(cCyan, String(stats.jobs))}`);
  if (stats.fixed > 0) parts.push(`${p.dim("Fixed:")} ${p.fg(cPurple, String(stats.fixed))}`);
  if (stats.escalated > 0) parts.push(`${p.dim("Failed:")} ${p.fg(cRed, String(stats.escalated))}`);
  const info = parts.join(p.dim("  \u00b7  "));
  return `\n${logo}\n\n  ${info}\n`;
}

function repoLabel(repoRoot: string): string {
  const parts = repoRoot
    .replace(/[/\\]+$/, "")
    .split(/[/\\]/)
    .filter(Boolean);
  return parts.slice(-2).join("/") || repoRoot;
}

function statusIcon(s: HistoryStatus, p: Palette): string {
  switch (s) {
    case "passed":
      return p.fg(cGreen, "\u2713");
    case "fixed":
      return p.fg(cPurple, "\u270e");
    case "escalated":
      return p.fg(cRed, "\u2717");
  }
}

function statusLabel(s: HistoryStatus, p: Palette): string {
  switch (s) {
    case "passed":
      return p.fg(cGreen, pad("PASS", 5));
    case "fixed":
      return p.fg(cPurple, pad("FIXED", 5));
    case "escalated":
      return p.fg(cRed, pad("FAIL", 5));
  }
}

export function formatRelative(iso: string, refMs: number): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "0s ago";
  const ms = Math.max(0, refMs - parsed);
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s ago`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ago`;
  return `${Math.floor(ms / 86_400_000)}d ago`;
}

export function findLatestAgent(entries: readonly HistoryEntry[]): string | null {
  let latest: string | null = null;
  let latestTs = Number.NEGATIVE_INFINITY;
  for (const entry of entries) {
    if (!entry.agent) continue;
    const ts = Date.parse(entry.lastAt);
    const comparable = Number.isFinite(ts) ? ts : Number.NEGATIVE_INFINITY;
    if (latest === null || comparable > latestTs) {
      latest = entry.agent;
      latestTs = comparable;
    }
  }
  return latest;
}

function renderRow(e: HistoryEntry, ongoing: boolean, refMs: number, p: Palette): string {
  const when = formatRelative(e.lastAt, refMs);
  const runs = e.runs > 1 ? `\u00d7${e.runs}` : "";
  const trailing: string[] = [];
  if (e.attempts > 1) trailing.push(`${e.attempts} attempts`);
  if (e.commitSha) trailing.push(stripTerminalControl(e.commitSha).slice(0, 8));
  if (e.errorFirstLine) trailing.push(stripTerminalControl(e.errorFirstLine));
  if (ongoing) trailing.push(p.dim("ongoing"));
  const trail = trailing.length > 0 ? `  ${p.dim(trailing.join("  "))}` : "";
  const safeJob = stripTerminalControl(e.job);
  return `  ${statusIcon(e.status, p)} ${statusLabel(e.status, p)}  ${p.bold(pad(safeJob, 22))}${p.dim(pad(when, 10))}${p.dim(pad(runs, 6))}${trail}`;
}

export async function runHistoryCommand(opts: HistoryOptions): Promise<number> {
  if (!["text", "json"].includes(opts.output)) {
    emitCommandError("text", "Expected --output text|json");
    return 2;
  }
  if (!Number.isSafeInteger(opts.limit) || opts.limit <= 0) {
    emitCommandError(opts.output, "Expected --limit to be a positive integer");
    return 2;
  }
  const repoRoot = resolve(opts.repo);
  if (!existsSync(repoRoot) || !statSync(repoRoot).isDirectory()) {
    emitCommandError(opts.output, `Error: invalid repo path: ${repoRoot}`);
    return 2;
  }

  const view = readHistory(repoRoot, { job: opts.job, limit: opts.limit });

  if (opts.output === "json") {
    process.stdout.write(
      `${formatValidatedJson(
        HistoryOutputSchema,
        {
          schema_version: PROTOCOL_SCHEMA_VERSION,
          finalized: view.finalized,
          ongoing: view.ongoing,
        },
        true,
      )}\n`,
    );
    return 0;
  }

  const palette = makePalette(shouldUseAnsiColor());
  const all = [...view.finalized, ...view.ongoing];
  const fixed = all.filter((e) => e.status === "fixed").length;
  const failed = all.filter((e) => e.status === "escalated").length;
  const passed = all.filter((e) => e.status === "passed").length;
  const passedRuns = all.filter((e) => e.status === "passed").reduce((acc, e) => acc + e.runs, 0);
  const totalRuns = all.reduce((acc, e) => acc + e.runs, 0);
  const distinctJobs = new Set(all.map((e) => e.job)).size;
  const latestAgent = findLatestAgent(all);

  const stats: HeaderStats = {
    agent: latestAgent,
    repo: repoLabel(repoRoot),
    streaks: all.length,
    runs: totalRuns,
    jobs: distinctJobs,
    fixed,
    escalated: failed,
  };

  if (view.finalized.length === 0 && view.ongoing.length === 0) {
    process.stdout.write(
      `${renderHeader(stats, palette)}\n  ${palette.dim("No runs recorded yet. Run `pulse run` first.")}\n\n`,
    );
    return 0;
  }

  const refMs = Date.now();
  const line = palette.dim("\u2500".repeat(72));

  process.stdout.write(`${renderHeader(stats, palette)}\n  ${line}\n`);
  for (const e of view.finalized) {
    process.stdout.write(`${renderRow(e, false, refMs, palette)}\n`);
  }
  if (view.ongoing.length > 0) {
    if (view.finalized.length > 0) process.stdout.write(`  ${line}\n`);
    for (const e of view.ongoing) {
      process.stdout.write(`${renderRow(e, true, refMs, palette)}\n`);
    }
  }
  process.stdout.write(`  ${line}\n\n`);

  const summary = [
    `${palette.fg(cGreen, palette.bold(String(passed)))} passed streaks`,
    `${palette.fg(cGreen, palette.dim(`(${passedRuns} runs)`))}`,
    `${palette.fg(cPurple, palette.bold(String(fixed)))} fixed`,
    `${palette.fg(cOrange, palette.bold(String(failed)))} escalated`,
  ].join(palette.dim("  \u00b7  "));

  process.stdout.write(`  ${summary}\n\n`);
  return 0;
}
