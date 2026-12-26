// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { createHash } from "node:crypto";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { stripTerminalControl } from "../util.js";
import type { GitSnapshot, JobResult, RunReport } from "./models.js";
import { checkStateDirectory, readState, replaceState, syncParentDir } from "./state.js";
import { LockAcquireError, PulseLock } from "./watcher.js";

const HISTORY_SCHEMA_VERSION = 1;
export const ROTATE_LINE_THRESHOLD = 5_000;
const HISTORY_DIR = ".pulse";
const HISTORY_FILE = "history.jsonl";
const HISTORY_BACKUP = "history.1.jsonl";
const HEAD_FILE = "history-head.json";
const MAX_READ_RETRIES = 4;
const INCOMPLETE_HISTORY_ERROR = "Incomplete history update. The next recording will recover it.";

export type HistoryStatus = "passed" | "fixed" | "escalated";

export interface HistoryEntry {
  v: number;
  job: string;
  status: HistoryStatus;
  agent: string | null;
  attempts: number;
  errorFirstLine: string | null;
  branch: string | null;
  commitSha: string | null;
  runs: number;
  firstAt: string;
  lastAt: string;
}

interface HeadFile {
  v: number;
  jobs: Record<string, HistoryEntry>;
}

function historyPaths(repoRoot: string) {
  const dir = join(repoRoot, HISTORY_DIR);
  return {
    dir,
    log: join(dir, HISTORY_FILE),
    backup: join(dir, HISTORY_BACKUP),
    head: join(dir, HEAD_FILE),
    pending: join(dir, "history-pending.json"),
  };
}

type Paths = ReturnType<typeof historyPaths>;
const entrySchema = z
  .object({
    v: z.literal(1),
    job: z.string(),
    status: z.enum(["passed", "fixed", "escalated"]),
    agent: z.string().nullable(),
    attempts: z.number().int().nonnegative(),
    errorFirstLine: z.string().nullable(),
    branch: z.string().nullable(),
    commitSha: z.string().nullable(),
    runs: z.number().int().positive(),
    firstAt: z.string().datetime(),
    lastAt: z.string().datetime(),
  })
  .strict();

function decodeHead(raw: string | null): HeadFile {
  const jobs: Record<string, HistoryEntry> = Object.create(null);
  if (raw !== null) {
    try {
      const parsed = z.object({ v: z.literal(1), jobs: z.object({}).passthrough() }).strict();
      const data = JSON.parse(raw);
      parsed.parse(data);
      for (const [key, value] of Object.entries(data.jobs)) {
        const entry = entrySchema.parse(value);
        if (entry.job !== key) throw new Error("Mismatched job key");
        jobs[key] = entry;
      }
    } catch {
      throw new Error("Invalid history-head.json. Preserve and inspect the file before retrying.");
    }
  }
  return { v: HISTORY_SCHEMA_VERSION, jobs };
}

function decodeLog(raw: string | null, file: string): HistoryEntry[] {
  if (raw === null) return [];
  const entries: HistoryEntry[] = [];
  for (const [i, line] of raw.split("\n").entries()) {
    if (!line.trim()) continue;
    try {
      entries.push(entrySchema.parse(JSON.parse(line)));
    } catch {
      throw new Error(`Invalid history entry at ${file}:${i + 1}`);
    }
  }
  return entries;
}

const changeSchema = z.object({ previous: z.string().nullable(), content: z.string() }).strict();
const pendingSchema = z
  .object({ head: changeSchema, log: changeSchema, backup: changeSchema.optional() })
  .strict();

function digest(raw: string | null) {
  return raw === null ? null : createHash("sha256").update(raw).digest("hex");
}

function sleepSync(ms: number): void {
  try {
    const view = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(view, 0, 0, ms);
  } catch {
    const end = performance.now() + ms;
    while (performance.now() < end) {
      // Short bounded fallback when SharedArrayBuffer is unavailable.
    }
  }
}

function recover(paths: Paths, raw: string): void {
  let changes: z.infer<typeof pendingSchema>;
  try {
    changes = pendingSchema.parse(JSON.parse(raw));
  } catch {
    throw new Error("Invalid pending history update. Inspect history-pending.json.");
  }
  decodeHead(changes.head.content);
  decodeLog(changes.log.content, HISTORY_FILE);
  if (changes.backup) decodeLog(changes.backup.content, HISTORY_BACKUP);
  const writes = new Map<string, string>();
  for (const key of ["backup", "log", "head"] as const) {
    const change = changes[key];
    if (!change) continue;
    const current = readState(paths[key]);
    if (current === change.content) continue;
    if (digest(current) !== change.previous)
      throw new Error("History changed outside the pending update");
    writes.set(paths[key], change.content);
  }
  for (const [path, content] of writes) replaceState(path, content);
  if (readState(paths.pending) !== raw) throw new Error("Pending history update changed");
  unlinkSync(paths.pending);
  syncParentDir(paths.pending);
}

function withHistoryLock<T>(paths: Paths, operation: () => T): T {
  const lock = new PulseLock(paths.dir, { lockName: "history.lock", registerSignals: false });
  try {
    lock.acquire();
  } catch (error) {
    if (error instanceof LockAcquireError)
      throw new Error(
        "History lock unavailable. Check for an active Pulse writer or a stale lock.",
        { cause: error },
      );
    throw error;
  }
  try {
    return operation();
  } finally {
    lock.release();
  }
}

function firstLine(text: string): string | null {
  const cleaned = stripTerminalControl(text).trim();
  if (!cleaned) return null;
  const head = (cleaned.split("\n", 1)[0] ?? "").trim();
  return head ? head.slice(0, 200) : null;
}

function classify(result: JobResult): HistoryStatus | null {
  if (result.status === "passed") return result.filesModified ? "fixed" : "passed";
  if (result.status === "escalated" || result.status === "failed") return "escalated";
  return null; // skipped, not_run -> not recorded
}

function entryFromResult(
  result: JobResult,
  status: HistoryStatus,
  agent: string,
  branch: string | null,
  commitSha: string | null,
  now: string,
): HistoryEntry {
  return {
    v: HISTORY_SCHEMA_VERSION,
    job: result.name,
    status,
    agent,
    attempts: result.attempts,
    errorFirstLine: status === "escalated" ? firstLine(result.errorLog) : null,
    branch,
    commitSha: status === "fixed" ? commitSha : null,
    runs: 1,
    firstAt: now,
    lastAt: now,
  };
}

function streakMatches(prev: HistoryEntry, next: HistoryEntry): boolean {
  return (
    prev.agent === next.agent &&
    prev.branch === next.branch &&
    prev.status === next.status &&
    prev.attempts === next.attempts &&
    prev.errorFirstLine === next.errorFirstLine &&
    prev.commitSha === next.commitSha
  );
}

interface RecordContext {
  repoRoot: string;
  agent: string;
  snap: Pick<GitSnapshot, "branch">;
  commitSha: string | null;
  now?: () => Date;
}

export function recordRun(report: RunReport, ctx: RecordContext): void {
  const paths = historyPaths(ctx.repoRoot);
  checkStateDirectory(paths.dir, true);
  withHistoryLock(paths, () => updateHistory(paths, report, ctx));
}

function updateHistory(paths: Paths, report: RunReport, ctx: RecordContext) {
  const pending = readState(paths.pending);
  if (pending !== null) recover(paths, pending);
  const initial = readState(paths.head);
  const head = decodeHead(initial);
  const log = readState(paths.log);
  const backup = readState(paths.backup);
  const previous = decodeLog(log, HISTORY_FILE);
  decodeLog(backup, HISTORY_BACKUP);
  const finalized = advanceStreaks(head, report, ctx);
  const content = `${JSON.stringify(head, null, 2)}\n`;
  decodeHead(content);
  if (!finalized.length) {
    replaceState(paths.head, content);
    return;
  }
  // Publish a replayable after-image before touching either side of a streak transition.
  const combined = `${[...previous, ...finalized].map((entry) => JSON.stringify(entry)).join("\n")}\n`;
  const rotate = previous.length + finalized.length >= ROTATE_LINE_THRESHOLD;
  const journal = JSON.stringify({
    head: { previous: digest(initial), content },
    log: { previous: digest(log), content: rotate ? "" : combined },
    backup: rotate ? { previous: digest(backup), content: combined } : undefined,
  });
  replaceState(paths.pending, journal);
  recover(paths, journal);
}

function advanceStreaks(head: HeadFile, report: RunReport, ctx: RecordContext) {
  const finalized: HistoryEntry[] = [];
  const nowIso = (ctx.now ? ctx.now() : new Date()).toISOString();

  for (const result of report.jobs) {
    const status = classify(result);
    if (!status) continue;

    const next = entryFromResult(result, status, ctx.agent, ctx.snap.branch, ctx.commitSha, nowIso);
    const prev = head.jobs[result.name];

    if (prev && streakMatches(prev, next)) {
      prev.runs += 1;
      prev.lastAt = nowIso;
    } else {
      if (prev) finalized.push(prev);
      head.jobs[result.name] = next;
    }
  }

  return finalized;
}

interface ReadOptions {
  job?: string;
  limit?: number;
}

interface HistoryView {
  finalized: HistoryEntry[];
  ongoing: HistoryEntry[];
}

function buildHistoryView(
  headRaw: string | null,
  backupRaw: string | null,
  logRaw: string | null,
  opts: ReadOptions,
): HistoryView {
  const head = decodeHead(headRaw);
  const finalized = [...decodeLog(backupRaw, HISTORY_BACKUP), ...decodeLog(logRaw, HISTORY_FILE)];
  let ongoing = Object.values(head.jobs);

  let filtered = finalized;
  if (opts.job) {
    filtered = filtered.filter((e) => e.job === opts.job);
    ongoing = ongoing.filter((e) => e.job === opts.job);
  }

  filtered.sort((a, b) => a.lastAt.localeCompare(b.lastAt));
  if (opts.limit && opts.limit > 0 && filtered.length > opts.limit) {
    filtered = filtered.slice(-opts.limit);
  }

  ongoing.sort((a, b) => a.job.localeCompare(b.job));
  return { finalized: filtered, ongoing };
}

function tryReadSnapshot(paths: Paths, opts: ReadOptions): HistoryView | "retry" {
  if (readState(paths.pending) !== null) return "retry";
  const headRaw = readState(paths.head);
  const backupRaw = readState(paths.backup);
  const logRaw = readState(paths.log);
  if (readState(paths.pending) !== null || readState(paths.head) !== headRaw) {
    return "retry";
  }
  return buildHistoryView(headRaw, backupRaw, logRaw, opts);
}

/** Lock-free atomic reader safe for read-only `.pulse/` directories and concurrent writers. */
export function readHistory(repoRoot: string, opts: ReadOptions = {}): HistoryView {
  const paths = historyPaths(repoRoot);
  if (!checkStateDirectory(paths.dir)) return { ongoing: [], finalized: [] };
  for (let attempt = 0; attempt < MAX_READ_RETRIES; attempt++) {
    const canRetry = attempt + 1 < MAX_READ_RETRIES;
    try {
      const result = tryReadSnapshot(paths, opts);
      if (result !== "retry") return result;
      if (!canRetry) throw new Error(INCOMPLETE_HISTORY_ERROR);
    } catch (error) {
      const transient =
        error instanceof Error && error.message === "Pulse state file changed while opening";
      if (!canRetry || !transient) throw error;
    }
    sleepSync(5 * (attempt + 1));
  }
  throw new Error(INCOMPLETE_HISTORY_ERROR);
}
