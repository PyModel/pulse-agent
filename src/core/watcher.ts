// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { randomUUID } from "node:crypto";
import {
  constants,
  type FSWatcher,
  type Stats,
  closeSync,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  unlinkSync,
  watch as watchFs,
  writeFileSync,
  writeSync,
} from "node:fs";
import { lstat as lstatAsync, readdir as readdirAsync } from "node:fs/promises";
import { basename, isAbsolute, join, relative } from "node:path";
import { registerRelease } from "./lock-signals.js";
import { checkStateDirectory } from "./state.js";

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
  ".pyright",
  ".angular",
]);

const IGNORE_FILES = new Set([".pulse.lock", ".pulse.lock.tmp", ".DS_Store", "Thumbs.db"]);
const KEEP_HIDDEN = new Set([".gitlab-ci.yml", ".github", ".gitignore"]);
const NON_ROOT_IGNORED_ERRNOS = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"]);
const ASYNC_STAT_CHUNK_SIZE = 32;

function isIgnoredPart(part: string): boolean {
  if (IGNORE_DIRS.has(part) || part.endsWith(".egg-info")) return true;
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
  if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) {
    return true;
  }
  const parts = rel.split(/[\\/]+/).filter((p) => p.length > 0);
  const last = parts[parts.length - 1];
  if (!last) return false;

  for (const part of parts.slice(0, -1)) {
    if (isIgnoredPart(part)) return true;
  }

  if (IGNORE_FILES.has(last) || last.endsWith(".egg-info")) return true;
  if (KEEP_HIDDEN.has(last)) return false;
  return last.startsWith(".");
}

function isTrackedFile(name: string): boolean {
  if (IGNORE_FILES.has(name) || name.endsWith(".egg-info")) return false;
  if (name.startsWith(".") && !KEEP_HIDDEN.has(name)) return false;
  return true;
}

function isIgnorableSubdirError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return !!code && NON_ROOT_IGNORED_ERRNOS.has(code);
}

function safeLstatSync(fullPath: string) {
  try {
    return lstatSync(fullPath);
  } catch (error) {
    if (isIgnorableSubdirError(error)) return null;
    throw error;
  }
}

async function safeLstatAsync(fullPath: string) {
  try {
    return await lstatAsync(fullPath);
  } catch (error) {
    if (isIgnorableSubdirError(error)) return null;
    throw error;
  }
}

function watchEntries(dir: string, repoRoot: string): string[] {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (dir === repoRoot || !isIgnorableSubdirError(error)) throw error;
    return [];
  }
}

async function watchEntriesAsync(dir: string, repoRoot: string): Promise<string[]> {
  try {
    return await readdirAsync(dir);
  } catch (error) {
    if (dir === repoRoot || !isIgnorableSubdirError(error)) throw error;
    return [];
  }
}

function recordEntry(
  name: string,
  full: string,
  st: Stats | null,
  repoRoot: string,
  snap: Map<string, [number, number]>,
  stack: string[],
): void {
  if (!st) return;
  if (st.isDirectory() && !isIgnoredPart(name)) stack.push(full);
  else if (st.isFile() && isTrackedFile(name)) {
    snap.set(relative(repoRoot, full), [st.mtimeMs, st.size]);
  }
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
    recordEntry(name, full, safeLstatSync(full), repoRoot, snap, stack);
  }
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(new AbortedError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {});
      reject(new AbortedError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function scanDirectoryAsync(
  dir: string,
  repoRoot: string,
  snap: Map<string, [number, number]>,
  stack: string[],
  signal?: AbortSignal,
): Promise<void> {
  const entries = await raceAbort(watchEntriesAsync(dir, repoRoot), signal);
  const candidates = entries.filter((name) => !(isIgnoredPart(name) && !isTrackedFile(name)));
  for (let i = 0; i < candidates.length; i += ASYNC_STAT_CHUNK_SIZE) {
    if (signal?.aborted) throw new AbortedError();
    const batch = candidates.slice(i, i + ASYNC_STAT_CHUNK_SIZE);
    const stats = await raceAbort(
      Promise.all(batch.map((name) => safeLstatAsync(join(dir, name)))),
      signal,
    );
    for (let j = 0; j < batch.length; j++) {
      const name = batch[j];
      if (!name) continue;
      recordEntry(name, join(dir, name), stats[j] ?? null, repoRoot, snap, stack);
    }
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

/** Non-blocking chunked snapshot traversal yielding to the event loop via async fs I/O. */
export async function fileSnapshotAsync(
  repoRoot: string,
  signal?: AbortSignal,
): Promise<Map<string, [number, number]>> {
  if (signal?.aborted) throw new AbortedError();
  const snap = new Map<string, [number, number]>();
  const stack = [repoRoot];
  while (stack.length > 0) {
    if (signal?.aborted) throw new AbortedError();
    const current = stack.pop();
    if (current === undefined) break;
    await scanDirectoryAsync(current, repoRoot, snap, stack, signal);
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
  if (signal?.aborted) return Promise.reject(new AbortedError());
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
  });
}

interface HybridWatcher {
  wait(ms: number, signal?: AbortSignal): Promise<void>;
  close(): void;
}

function createHybridWatcher(repoRoot: string): HybridWatcher {
  let watcher: FSWatcher | null = null;
  let dirty = false;
  let wake: (() => void) | null = null;

  const notify = (filename: string | Buffer | null) => {
    if (filename !== null && shouldIgnore(join(repoRoot, String(filename)), repoRoot)) return;
    dirty = true;
    if (wake) {
      const fn = wake;
      wake = null;
      fn();
    }
  };

  try {
    const recursive = process.platform === "darwin" || process.platform === "win32";
    watcher = watchFs(repoRoot, { recursive, persistent: false }, (_eventType, filename) => {
      notify(filename);
    });
    watcher.on("error", () => {
      watcher?.close();
      watcher = null;
    });
  } catch {
    watcher = null;
  }

  return {
    wait(ms: number, signal?: AbortSignal): Promise<void> {
      if (signal?.aborted) return Promise.reject(new AbortedError());
      if (dirty) {
        dirty = false;
        return Promise.resolve();
      }
      if (!watcher) return sleep(ms, signal);
      return new Promise((resolve, reject) => {
        const finish = (err?: Error) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          if (wake === onFsEvent) wake = null;
          if (err) reject(err);
          else resolve();
        };
        const onFsEvent = () => {
          dirty = false;
          finish();
        };
        const onAbort = () => finish(new AbortedError());
        const timer = setTimeout(() => finish(), ms);
        wake = onFsEvent;
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    close() {
      wake = null;
      if (!watcher) return;
      try {
        watcher.close();
      } catch {
        // Ignore close failures on shutdown.
      }
      watcher = null;
    },
  };
}

export class AbortedError extends Error {
  constructor() {
    super("aborted");
    this.name = "AbortedError";
  }
}

function validateWatchConfig(cfg: WatchConfig): void {
  if (
    !Number.isFinite(cfg.pollInterval) ||
    cfg.pollInterval < 0.001 ||
    cfg.pollInterval * 1000 > 2147483647 ||
    !Number.isFinite(cfg.debounceSeconds) ||
    cfg.debounceSeconds < 0
  ) {
    throw new RangeError("Invalid watch interval or debounce");
  }
}

async function waitUntilQuiet(
  repoRoot: string,
  initial: Map<string, [number, number]>,
  debounceMs: number,
  pollMs: number,
  hybrid: HybridWatcher,
  signal?: AbortSignal,
): Promise<void> {
  let current = initial;
  let lastChangeTs = performance.now();
  while (true) {
    if (signal?.aborted) throw new AbortedError();
    const remaining = debounceMs - (performance.now() - lastChangeTs);
    if (remaining <= 0) return;
    await hybrid.wait(Math.min(pollMs, Math.max(1, Math.ceil(remaining))), signal);
    if (signal?.aborted) throw new AbortedError();
    const newSnap = await fileSnapshotAsync(repoRoot, signal);
    if (!snapshotsEqual(newSnap, current)) {
      current = newSnap;
      lastChangeTs = performance.now();
      continue;
    }
    if (performance.now() - lastChangeTs >= debounceMs) return;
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
  validateWatchConfig(cfg);

  // Keep synchronous pre-check when beforeRun is supplied so edits made during CI resolve immediately.
  let current = beforeRun ? fileSnapshot(repoRoot) : await fileSnapshotAsync(repoRoot, signal);
  const baseline = beforeRun ?? current;

  if (!snapshotsEqual(current, baseline) && !cfg.debounceSeconds) return;

  const pollMs = cfg.pollInterval * 1000;
  const hybrid = createHybridWatcher(repoRoot);
  try {
    while (snapshotsEqual(current, baseline)) {
      if (signal?.aborted) throw new AbortedError();
      await hybrid.wait(pollMs, signal);
      if (signal?.aborted) throw new AbortedError();
      current = await fileSnapshotAsync(repoRoot, signal);
    }
    if (cfg.debounceSeconds > 0) {
      await waitUntilQuiet(repoRoot, current, cfg.debounceSeconds * 1000, pollMs, hybrid, signal);
    }
  } finally {
    hybrid.close();
  }
}

// ============================================================================
// Self-healing Pulse watch lock
// ============================================================================

const HEARTBEAT_INTERVAL_MS = 5_000;
const DEFAULT_HEARTBEAT_STALE_MS = 30_000;
const LOCKFILE_NAME = ".pulse.lock";
const LOCKFILE_MAX_BYTES = 4096;
const LOCKFILE_FIXED_BYTES = 512;
const LOCK_OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const RECLAIM_IN_PROGRESS_MSG =
  "Watch lock recovery in progress. Inspect the recovery guard if it persists.";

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
  bootId?: string;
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
  bootId?: () => string | null;
  inStateDir?: boolean;
  lockName?: string;
}

let cachedBootId: string | null | undefined;

function readInitStartTicks(): string | null {
  try {
    const initStat = readFileSync("/proc/1/stat", "utf8");
    const closeParen = initStat.lastIndexOf(")");
    if (closeParen === -1) return null;
    const fields = initStat
      .slice(closeParen + 2)
      .trim()
      .split(/\s+/);
    // Field 22 in /proc/1/stat is starttime (index 19 after the comm field).
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

function detectBootId(): string | null {
  if (cachedBootId !== undefined) return cachedBootId;
  if (process.platform !== "linux") {
    cachedBootId = null;
    return cachedBootId;
  }
  try {
    const bootUuid = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (!bootUuid) {
      cachedBootId = null;
      return cachedBootId;
    }
    const startTicks = readInitStartTicks();
    cachedBootId = startTicks ? `${bootUuid}:${startTicks}` : bootUuid;
    return cachedBootId;
  } catch {
    cachedBootId = null;
    return cachedBootId;
  }
}

function serializeLockfile(body: LockfileV1): Buffer {
  const json = JSON.stringify(body);
  const jsonBytes = Buffer.byteLength(json, "utf8");
  if (jsonBytes + 1 >= LOCKFILE_FIXED_BYTES) {
    return Buffer.from(`${json}\n`, "utf8");
  }
  const padLen = LOCKFILE_FIXED_BYTES - jsonBytes - 1;
  return Buffer.from(`${json}${" ".repeat(padLen)}\n`, "utf8");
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

function readLockfileBounded(path: string): { raw: string; mtimeMs: number } | null {
  const fd = openSync(path, LOCK_OPEN_FLAGS);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new LockAcquireError("Unsafe watch lock type");
    if (st.size > LOCKFILE_MAX_BYTES) return null;
    const readCap = LOCKFILE_MAX_BYTES + 1;
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(4096, readCap));
    while (total < readCap) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, readCap - total), null);
      if (n <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
      total += n;
    }
    if (total > LOCKFILE_MAX_BYTES) return null;
    return { raw: Buffer.concat(chunks, total).toString("utf8"), mtimeMs: st.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

export function parseLockfile(path: string): ParsedLockfile {
  const read = readLockfileBounded(path);
  if (!read) return { kind: "malformed" };
  const { raw, mtimeMs } = read;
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
    return { kind: "legacy", pid: n, mtime: mtimeMs };
  }
  return { kind: "malformed" };
}

interface DecideDeps {
  now: () => number;
  pidAlive: PidChecker;
  probeCmdline: CmdlineProbe;
  heartbeatStaleMs: number;
  legacyStaleAgeMs: number;
  bootId: string | null;
}

export function decide(
  parsed: ParsedLockfile,
  deps: Pick<DecideDeps, "pidAlive"> & Partial<DecideDeps>,
): "reclaim" | "block" {
  // Staleness, command lines and PIDs cannot prove ownership of a live process.
  if (parsed.kind === "empty" || parsed.kind === "malformed") return "block";
  if (
    parsed.kind === "v1" &&
    parsed.data.bootId &&
    deps.bootId &&
    parsed.data.bootId !== deps.bootId
  ) {
    return "reclaim";
  }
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

function safeUnlinkIfSame(path: string, expected: { dev: number; ino: number }): void {
  if (!sameFile(path, expected)) return;
  try {
    unlinkSync(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

function cleanupUnlinkQuietly(
  path: string,
  expected: { dev: number; ino: number } | undefined,
): void {
  if (!expected) return;
  try {
    if (sameFile(path, expected)) unlinkSync(path);
  } catch {
    // Cleanup in finally must not mask primary errors.
  }
}

export class PulseLock {
  private readonly repoRoot: string;
  private readonly dir: string;
  private readonly path: string;
  private fd: number | null = null;
  private lastState: LockfileV1 | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private unregisterSignals: (() => void) | null = null;
  private readonly now: () => number;
  private readonly getBootId: () => string | null;
  private failure: Error | null = null;

  constructor(
    repoRoot: string,
    private readonly opts: PulseLockOptions = {},
  ) {
    const lockName = opts.lockName ?? LOCKFILE_NAME;
    if (!lockName || lockName === "." || lockName === ".." || /[/\\:\0]/.test(lockName)) {
      throw new LockAcquireError(`Invalid lock file name: ${lockName}`);
    }
    this.repoRoot = repoRoot;
    this.dir = opts.inStateDir ? join(repoRoot, ".pulse") : repoRoot;
    this.path = join(this.dir, lockName);
    this.now = opts.now ?? Date.now;
    this.getBootId = opts.bootId ?? detectBootId;
  }

  private readLockOrNull(filePath: string): ParsedLockfile | null {
    const stat = lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile()) throw new LockAcquireError("Unsafe watch lock type");
    try {
      return parseLockfile(filePath);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  private assertNoLiveLegacyLock(): void {
    if (!this.opts.inStateDir) return;
    const parsed = this.readLockOrNull(join(this.repoRoot, LOCKFILE_NAME));
    if (!parsed) return;
    const decision = decide(parsed, {
      pidAlive: this.opts.pidAlive ?? pidAlive,
      bootId: this.getBootId(),
      now: this.now,
      heartbeatStaleMs: this.opts.heartbeatStaleMs ?? DEFAULT_HEARTBEAT_STALE_MS,
    });
    if (decision !== "block") return;
    const pid =
      parsed.kind === "v1" ? parsed.data.pid : parsed.kind === "legacy" ? parsed.pid : null;
    throw new LockAcquireError(
      pid
        ? `Another Pulse watch is already running (pid ${pid}).`
        : "Unknown lock owner. Inspect the watch lock before retrying.",
    );
  }

  acquire(): void {
    if (this.fd !== null) throw new LockAcquireError("Pulse lock already held");
    this.assertNoLiveLegacyLock();
    if (this.opts.inStateDir || basename(this.dir) === ".pulse") {
      checkStateDirectory(this.dir, true);
    }
    const owner = randomUUID();
    const tmp = `${this.path}.${owner}`;
    const now = this.now();
    const bootId = this.getBootId();
    const body: LockfileV1 = {
      version: 1,
      pid: process.pid,
      owner,
      cmdline: "pulse run --watch",
      startedAt: now,
      heartbeatAt: now,
      ...(bootId ? { bootId } : {}),
    };
    const fd = openSync(tmp, "wx+", 0o600);
    try {
      try {
        writeFileSync(fd, serializeLockfile(body));
        this.publish(tmp);
        this.fd = fd;
        this.lastState = body;
        this.failure = null;
      } finally {
        cleanupUnlinkQuietly(tmp, fstatSync(fd));
      }
      if (this.opts.registerSignals === true)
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
    const decision = decide(parsed, {
      pidAlive: this.opts.pidAlive ?? pidAlive,
      bootId: this.getBootId(),
      now: this.now,
      heartbeatStaleMs: this.opts.heartbeatStaleMs ?? DEFAULT_HEARTBEAT_STALE_MS,
    });
    if (decision === "block") {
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

  private canReclaimGuard(
    guard: string,
    guardStat: { dev: number; ino: number; mtimeMs: number },
  ): boolean {
    let parsed: ParsedLockfile;
    try {
      parsed = parseLockfile(guard);
    } catch (error) {
      return isMissing(error);
    }
    const staleThreshold = this.opts.heartbeatStaleMs ?? DEFAULT_HEARTBEAT_STALE_MS;
    if (parsed.kind === "empty" || parsed.kind === "malformed") {
      return this.now() - guardStat.mtimeMs > staleThreshold;
    }
    const decision = decide(parsed, {
      pidAlive: this.opts.pidAlive ?? pidAlive,
      bootId: this.getBootId(),
    });
    return decision === "reclaim" || this.now() - guardStat.mtimeMs > staleThreshold;
  }

  private tryLinkGuard(tmp: string, guard: string): boolean {
    try {
      linkSync(tmp, guard);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  }

  private acquireReclaimGuard(tmp: string, guard: string): void {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (this.tryLinkGuard(tmp, guard)) return;
      const guardStat = lstatSync(guard, { throwIfNoEntry: false });
      if (!guardStat) continue;
      if (!guardStat.isFile()) {
        throw new LockAcquireError("Unsafe watch lock recovery guard.");
      }
      if (!this.canReclaimGuard(guard, guardStat)) {
        throw new LockAcquireError(RECLAIM_IN_PROGRESS_MSG);
      }
      safeUnlinkIfSame(guard, guardStat);
    }
    throw new LockAcquireError(RECLAIM_IN_PROGRESS_MSG);
  }

  private removeStale(
    tmp: string,
    stat: { dev: number; ino: number },
    parsed: ParsedLockfile,
  ): void {
    // Only one contender may remove this stale inode. A replacement has its own identity.
    const guard = `${this.path}.reclaim.${stat.dev}.${stat.ino}`;
    this.acquireReclaimGuard(tmp, guard);
    try {
      if (!sameFile(this.path, stat)) return;
      let current: ParsedLockfile;
      try {
        current = parseLockfile(this.path);
      } catch (error) {
        if (isMissing(error)) return;
        throw error;
      }
      if (JSON.stringify(current) === JSON.stringify(parsed)) {
        safeUnlinkIfSame(this.path, stat);
      }
    } finally {
      cleanupUnlinkQuietly(guard, lstatSync(tmp, { throwIfNoEntry: false }));
    }
  }

  private ownsLock(): boolean {
    if (this.fd === null || !this.lastState) return false;
    let fdStat: ReturnType<typeof fstatSync>;
    try {
      fdStat = fstatSync(this.fd);
    } catch {
      return false;
    }
    if (!sameFile(this.path, fdStat)) return false;
    let parsed: ParsedLockfile;
    try {
      parsed = parseLockfile(this.path);
    } catch {
      return false;
    }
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
      const bytes = serializeLockfile(body);
      if (writeSync(this.fd, bytes, 0, bytes.length, 0) !== bytes.length)
        throw new Error("Partial heartbeat write");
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
      if (this.ownsLock()) {
        try {
          unlinkSync(this.path);
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
      }
    } finally {
      const fd = this.fd;
      this.fd = null;
      this.lastState = null;
      try {
        closeSync(fd);
      } catch {
        // Ignore close error on teardown.
      }
    }
  }
}
