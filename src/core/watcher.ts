// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join, relative } from "node:path";
import { registerRelease } from "./lock-signals.js";

const IGNORE_DIRS = new Set([
  ".git",
  ".venv",
  "venv",
  "env",
  ".env",
  "node_modules",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".nox",
  "dist",
  "build",
  "target",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  "coverage",
  ".coverage",
  "htmlcov",
  ".idea",
  ".vscode",
  ".DS_Store",
  ".pulse",
  ".eggs",
  "*.egg-info",
  ".pyright",
  ".angular",
]);

const IGNORE_FILES = new Set([".pulse.lock", ".pulse.lock.tmp", ".DS_Store", "Thumbs.db"]);

const KEEP_HIDDEN = new Set([".gitlab-ci.yml", ".github", ".gitignore"]);

function isIgnoredPart(part: string): boolean {
  if (IGNORE_DIRS.has(part)) return true;
  if (KEEP_HIDDEN.has(part)) return false;
  return part.startsWith(".") && part !== "." && part !== "..";
}

export function shouldIgnore(filePath: string, repoRoot: string): boolean {
  let rel: string;
  try {
    rel = relative(repoRoot, filePath);
  } catch {
    return true;
  }
  const parts = rel.split("/").filter((p) => p.length > 0);
  const last = parts[parts.length - 1];
  if (!last) return false;

  for (const part of parts.slice(0, -1)) {
    if (isIgnoredPart(part)) return true;
  }

  if (IGNORE_FILES.has(last)) return true;
  if (KEEP_HIDDEN.has(last)) return false;
  return last.startsWith(".");
}

function isTrackedFile(name: string): boolean {
  if (IGNORE_FILES.has(name)) return false;
  if (name.startsWith(".") && !KEEP_HIDDEN.has(name)) return false;
  return true;
}

function scanDirectory(
  dir: string,
  repoRoot: string,
  snap: Map<string, [number, number]>,
  stack: string[],
): void {
  const entries = watchEntries(dir, repoRoot);
  for (const name of entries) {
    if (isIgnoredPart(name) && !isTrackedFile(name)) continue;
    const full = join(dir, name);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isDirectory() && !isIgnoredPart(name)) stack.push(full);
    else if (st.isFile() && isTrackedFile(name))
      snap.set(relative(repoRoot, full), [st.mtimeMs, st.size]);
  }
}

function watchEntries(dir: string, repoRoot: string) {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (dir === repoRoot || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  }
}

export function fileSnapshot(repoRoot: string): Map<string, [number, number]> {
  const snap = new Map<string, [number, number]>();
  const stack = [repoRoot];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    scanDirectory(current, repoRoot, snap, stack);
  }
  return snap;
}

export interface WatchConfig {
  debounceSeconds: number;
  pollInterval: number;
}

const DEFAULT_WATCH_CONFIG: WatchConfig = {
  debounceSeconds: 30,
  pollInterval: 1.0,
};

function snapshotsEqual(
  a: Map<string, [number, number]>,
  b: Map<string, [number, number]>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [key, [mtime, size]] of a) {
    const bVal = b.get(key);
    if (!bVal || bVal[0] !== mtime || bVal[1] !== size) return false;
  }
  return true;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new AbortedError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

export class AbortedError extends Error {
  constructor() {
    super("aborted");
    this.name = "AbortedError";
  }
}

export async function waitForChangeThenIdle(
  repoRoot: string,
  config?: Partial<WatchConfig>,
  signal?: AbortSignal,
  beforeRun?: ReturnType<typeof fileSnapshot>,
): Promise<void> {
  const cfg = { ...DEFAULT_WATCH_CONFIG, ...config };
  if (signal?.aborted) throw new AbortedError();
  if (
    !Number.isFinite(cfg.pollInterval) ||
    cfg.pollInterval < 0.001 ||
    cfg.pollInterval * 1000 > 2147483647 ||
    !Number.isFinite(cfg.debounceSeconds) ||
    cfg.debounceSeconds < 0
  ) {
    throw new RangeError("Invalid watch interval or debounce");
  }
  let current = fileSnapshot(repoRoot);
  const baseline = beforeRun ?? current;

  const checkAbort = () => {
    if (signal?.aborted) throw new AbortedError();
  };

  // Phase 1: wait for any change
  while (snapshotsEqual(current, baseline)) {
    checkAbort();
    await sleep(cfg.pollInterval * 1000, signal);
    checkAbort();
    current = fileSnapshot(repoRoot);
  }

  // Phase 2: wait for quiet
  if (!cfg.debounceSeconds) return;
  let lastChangeTs = performance.now();
  while (true) {
    checkAbort();
    await sleep(cfg.pollInterval * 1000, signal);
    checkAbort();
    const newSnap = fileSnapshot(repoRoot);
    if (!snapshotsEqual(newSnap, current)) {
      current = newSnap;
      lastChangeTs = performance.now();
      continue;
    }
    if (performance.now() - lastChangeTs >= cfg.debounceSeconds * 1000) {
      return;
    }
  }
}

// ============================================================================
// Self-healing Pulse watch lock
// ============================================================================

const HEARTBEAT_INTERVAL_MS = 5_000;
const LOCKFILE_NAME = ".pulse.lock";
export class LockAcquireError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LockAcquireError";
  }
}

export interface LockfileV1 {
  version: 1;
  pid: number;
  cmdline: string;
  startedAt: number;
  heartbeatAt: number;
  owner?: string;
}

type ParsedLockfile =
  | { kind: "v1"; data: LockfileV1 }
  | { kind: "legacy"; pid: number; mtime: number }
  | { kind: "malformed" }
  | { kind: "empty" };

export type PidChecker = (pid: number) => boolean;
export type CmdlineProbe = (pid: number) => string | null;
export type Signaler = (pid: number, signal: NodeJS.Signals | 0) => void;

export interface PulseLockOptions {
  now?: () => number;
  pidAlive?: PidChecker;
  probeCmdline?: CmdlineProbe;
  signal?: Signaler;
  heartbeatIntervalMs?: number;
  heartbeatStaleMs?: number;
  termGraceMs?: number;
  killGraceMs?: number;
  legacyStaleAgeMs?: number;
  registerSignals?: boolean;
  onError?: (error: Error) => void;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw err;
  }
}

export function parseLockfile(path: string): ParsedLockfile {
  const raw = readFileSync(path, "utf-8");
  if (raw.length === 0) return { kind: "empty" };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { kind: "empty" };
  // Try JSON v1 first.
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed);
      if (
        obj &&
        typeof obj === "object" &&
        obj.version === 1 &&
        Number.isInteger(obj.pid) &&
        obj.pid > 0 &&
        obj.pid <= 2147483647 &&
        typeof obj.cmdline === "string" &&
        typeof obj.startedAt === "number" &&
        typeof obj.heartbeatAt === "number"
      ) {
        return { kind: "v1", data: obj as LockfileV1 };
      }
    } catch {
      // fall through
    }
    return { kind: "malformed" };
  }
  // Legacy plain integer.
  const n = Number.parseInt(trimmed, 10);
  if (n > 0 && n <= 2147483647 && String(n) === trimmed) {
    return { kind: "legacy", pid: n, mtime: statSync(path).mtimeMs };
  }
  return { kind: "malformed" };
}

interface DecideDeps {
  now: () => number;
  pidAlive: PidChecker;
  probeCmdline: CmdlineProbe;
  heartbeatStaleMs: number;
  legacyStaleAgeMs: number;
}

export function decide(
  parsed: ParsedLockfile,
  deps: Pick<DecideDeps, "pidAlive"> & Partial<DecideDeps>,
): "reclaim" | "block" {
  // Staleness, command lines and PIDs cannot prove ownership of a live process.
  if (parsed.kind === "empty" || parsed.kind === "malformed") return "block";
  const pid = parsed.kind === "legacy" ? parsed.pid : parsed.data.pid;
  return deps.pidAlive(pid) ? "block" : "reclaim";
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function sameFile(path: string, expected: { dev: number; ino: number }): boolean {
  const actual = lstatSync(path, { throwIfNoEntry: false });
  return !!actual && actual.isFile() && actual.dev === expected.dev && actual.ino === expected.ino;
}

export class PulseLock {
  private readonly path: string;
  private fd: number | null = null;
  private lastState: LockfileV1 | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private unregisterSignals: (() => void) | null = null;
  private readonly now: () => number;
  private failure: Error | null = null;

  constructor(
    repoRoot: string,
    private readonly opts: PulseLockOptions = {},
  ) {
    this.path = join(repoRoot, LOCKFILE_NAME);
    this.now = opts.now ?? Date.now;
  }

  acquire(): void {
    if (this.fd !== null) throw new LockAcquireError("Pulse lock already held");
    const owner = randomUUID();
    const tmp = `${this.path}.${owner}`;
    const now = this.now();
    const body = {
      version: 1 as const,
      pid: process.pid,
      owner,
      cmdline: "pulse run --watch",
      startedAt: now,
      heartbeatAt: now,
    };
    const fd = openSync(tmp, "wx+", 0o600);
    try {
      try {
        writeFileSync(fd, JSON.stringify(body));
        this.publish(tmp);
        this.fd = fd;
        this.lastState = body;
        this.failure = null;
      } finally {
        if (sameFile(tmp, fstatSync(fd))) unlinkSync(tmp);
      }
      if (this.opts.registerSignals !== false)
        this.unregisterSignals = registerRelease(() => this.release());
      this.heartbeatTimer = setInterval(
        () => this.tick(),
        this.opts.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS,
      );
      this.heartbeatTimer.unref();
    } catch (error) {
      if (this.fd === null) closeSync(fd);
      else this.release();
      throw error;
    }
  }

  private publish(tmp: string): void {
    for (let attempt = 0; attempt < 16; attempt++) {
      try {
        // Publish a complete record without overwriting another contender.
        linkSync(tmp, this.path);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      this.recover(tmp);
    }
    throw new LockAcquireError("Watch lock contention");
  }

  private recover(tmp: string): void {
    const stat = lstatSync(this.path, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile()) throw new LockAcquireError("Unsafe watch lock type");
    let parsed: ParsedLockfile;
    try {
      parsed = parseLockfile(this.path);
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    if (decide(parsed, { pidAlive: this.opts.pidAlive ?? pidAlive }) === "block") {
      const pid =
        parsed.kind === "v1" ? parsed.data.pid : parsed.kind === "legacy" ? parsed.pid : null;
      throw new LockAcquireError(
        pid
          ? `Another Pulse watch is already running (pid ${pid}).`
          : "Unknown lock owner. Inspect the watch lock before retrying.",
      );
    }
    this.removeStale(tmp, stat, parsed);
  }

  private removeStale(
    tmp: string,
    stat: { dev: number; ino: number },
    parsed: ParsedLockfile,
  ): void {
    // Only one contender may remove this stale inode. A replacement has its own identity.
    const guard = `${this.path}.reclaim.${stat.dev}.${stat.ino}`;
    try {
      linkSync(tmp, guard);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new LockAcquireError(
          "Watch lock recovery in progress. Inspect the recovery guard if it persists.",
        );
      throw error;
    }
    try {
      if (
        sameFile(this.path, stat) &&
        JSON.stringify(parseLockfile(this.path)) === JSON.stringify(parsed)
      )
        unlinkSync(this.path);
    } finally {
      if (sameFile(guard, lstatSync(tmp))) unlinkSync(guard);
    }
  }

  private ownsLock(): boolean {
    if (this.fd === null || !this.lastState || !sameFile(this.path, fstatSync(this.fd)))
      return false;
    const parsed = parseLockfile(this.path);
    return (
      parsed.kind === "v1" &&
      parsed.data.owner === this.lastState.owner &&
      parsed.data.pid === process.pid
    );
  }

  assertHeld(): void {
    if (this.failure) throw this.failure;
    if (!this.ownsLock()) throw new LockAcquireError("Watch lock ownership lost");
  }

  private tick(): void {
    if (this.fd === null || !this.lastState) return;
    try {
      this.assertHeld();
      const body = { ...this.lastState, heartbeatAt: this.now() };
      const bytes = Buffer.from(JSON.stringify(body));
      if (writeSync(this.fd, bytes, 0, bytes.length, 0) !== bytes.length)
        throw new Error("Partial heartbeat write");
      ftruncateSync(this.fd, bytes.length);
      this.lastState = body;
    } catch (error) {
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.failure = error instanceof Error ? error : new Error(String(error));
      if (this.opts.onError) this.opts.onError(this.failure);
      else console.error("Pulse watch heartbeat failed:", this.failure.message);
    }
  }

  release(): void {
    if (this.fd === null) return;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.unregisterSignals?.();
    this.unregisterSignals = null;
    try {
      if (this.ownsLock()) unlinkSync(this.path);
    } finally {
      const fd = this.fd;
      this.fd = null;
      this.lastState = null;
      closeSync(fd);
    }
  }
}
