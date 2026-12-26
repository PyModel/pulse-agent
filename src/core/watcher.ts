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
const ASYNC_STAT_CHUNK = 32;

const isIgnoredPart = (part: string) =>
  IGNORE_DIRS.has(part) ||
  part.endsWith(".egg-info") ||
  (!KEEP_HIDDEN.has(part) && part.startsWith(".") && part !== "." && part !== "..");

const isTrackedFile = (name: string) =>
  !IGNORE_FILES.has(name) &&
  !name.endsWith(".egg-info") &&
  (!name.startsWith(".") || KEEP_HIDDEN.has(name));

const isIgnorableErr = (err: unknown) => {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return !!code && NON_ROOT_IGNORED_ERRNOS.has(code);
};

export function shouldIgnore(filePath: string, repoRoot: string): boolean {
  let rel: string;
  try {
    rel = relative(repoRoot, filePath);
  } catch {
    return true;
  }
  if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel))
    return true;
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  const last = parts[parts.length - 1];
  if (!last) return false;
  if (parts.slice(0, -1).some(isIgnoredPart)) return true;
  return !isTrackedFile(last);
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
  else if (st.isFile() && isTrackedFile(name))
    snap.set(relative(repoRoot, full), [st.mtimeMs, st.size]);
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
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

export function fileSnapshot(repoRoot: string): Map<string, [number, number]> {
  const snap = new Map<string, [number, number]>();
  const stack = [repoRoot];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch (err) {
      if (dir === repoRoot || !isIgnorableErr(err)) throw err;
      continue;
    }
    for (const name of entries) {
      if (isIgnoredPart(name) && !isTrackedFile(name)) continue;
      const full = join(dir, name);
      let st: Stats | null = null;
      try {
        st = lstatSync(full);
      } catch (err) {
        if (!isIgnorableErr(err)) throw err;
      }
      recordEntry(name, full, st, repoRoot, snap, stack);
    }
  }
  return snap;
}

export async function fileSnapshotAsync(
  repoRoot: string,
  signal?: AbortSignal,
): Promise<Map<string, [number, number]>> {
  if (signal?.aborted) throw new AbortedError();
  const snap = new Map<string, [number, number]>();
  const stack = [repoRoot];
  while (stack.length > 0) {
    if (signal?.aborted) throw new AbortedError();
    const dir = stack.pop()!;
    let entries: string[];
    try {
      entries = await raceAbort(readdirAsync(dir), signal);
    } catch (err) {
      if (err instanceof AbortedError || dir === repoRoot || !isIgnorableErr(err)) throw err;
      continue;
    }
    const candidates = entries.filter((n) => !(isIgnoredPart(n) && !isTrackedFile(n)));
    for (let i = 0; i < candidates.length; i += ASYNC_STAT_CHUNK) {
      if (signal?.aborted) throw new AbortedError();
      const batch = candidates.slice(i, i + ASYNC_STAT_CHUNK);
      const stats = await raceAbort(
        Promise.all(
          batch.map((n) =>
            lstatAsync(join(dir, n)).catch((err) => {
              if (isIgnorableErr(err)) return null;
              throw err;
            }),
          ),
        ),
        signal,
      );
      for (let j = 0; j < batch.length; j++) {
        recordEntry(batch[j]!, join(dir, batch[j]!), stats[j] ?? null, repoRoot, snap, stack);
      }
    }
  }
  return snap;
}

export interface WatchConfig {
  debounceSeconds: number;
  pollInterval: number;
}

const DEFAULT_WATCH_CONFIG: WatchConfig = { debounceSeconds: 30, pollInterval: 1.0 };

function snapshotsEqual(
  a: Map<string, [number, number]>,
  b: Map<string, [number, number]>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [k, [mtime, size]] of a) {
    const bv = b.get(k);
    if (!bv || bv[0] !== mtime || bv[1] !== size) return false;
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

function createHybridWatcher(repoRoot: string) {
  let watcher: FSWatcher | null = null;
  let dirty = false;
  let wake: (() => void) | null = null;
  try {
    const recursive = process.platform === "darwin" || process.platform === "win32";
    watcher = watchFs(repoRoot, { recursive, persistent: false }, (_ev, filename) => {
      if (filename !== null && shouldIgnore(join(repoRoot, String(filename)), repoRoot)) return;
      dirty = true;
      const fn = wake;
      wake = null;
      fn?.();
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
      try {
        watcher?.close();
      } catch {
        // ignore close failures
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
      const debounceMs = cfg.debounceSeconds * 1000;
      let lastChange = performance.now();
      for (;;) {
        if (signal?.aborted) throw new AbortedError();
        const remaining = debounceMs - (performance.now() - lastChange);
        if (remaining <= 0) return;
        await hybrid.wait(Math.min(pollMs, Math.max(1, Math.ceil(remaining))), signal);
        if (signal?.aborted) throw new AbortedError();
        const next = await fileSnapshotAsync(repoRoot, signal);
        if (!snapshotsEqual(next, current)) {
          current = next;
          lastChange = performance.now();
        } else if (performance.now() - lastChange >= debounceMs) return;
      }
    }
  } finally {
    hybrid.close();
  }
}

// ============================================================================
// Self-healing Pulse watch lock
// ============================================================================

const HEARTBEAT_MS = 5_000;
const STALE_MS = 30_000;
const LOCK_NAME = ".pulse.lock";
const LOCK_MAX_BYTES = 4096;
const LOCK_FIXED_BYTES = 512;
const LOCK_OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const RECLAIM_MSG = "Watch lock recovery in progress. Inspect the recovery guard if it persists.";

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
function detectBootId(): string | null {
  if (cachedBootId !== undefined) return cachedBootId;
  if (process.platform !== "linux") return (cachedBootId = null);
  try {
    const uuid = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (!uuid) return (cachedBootId = null);
    let ticks: string | null = null;
    try {
      const stat = readFileSync("/proc/1/stat", "utf8");
      const close = stat.lastIndexOf(")");
      if (close !== -1)
        ticks =
          stat
            .slice(close + 2)
            .trim()
            .split(/\s+/)[19] ?? null;
    } catch {
      // ignore
    }
    return (cachedBootId = ticks ? `${uuid}:${ticks}` : uuid);
  } catch {
    return (cachedBootId = null);
  }
}

function serializeLockfile(body: LockfileV1): Buffer {
  const json = JSON.stringify(body);
  const bytes = Buffer.byteLength(json, "utf8");
  return bytes + 1 >= LOCK_FIXED_BYTES
    ? Buffer.from(`${json}\n`, "utf8")
    : Buffer.from(`${json}${" ".repeat(LOCK_FIXED_BYTES - bytes - 1)}\n`, "utf8");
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
  const fd = openSync(path, LOCK_OPEN_FLAGS);
  let raw = "";
  let mtimeMs = 0;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new LockAcquireError("Unsafe watch lock type");
    if (st.size > LOCK_MAX_BYTES) return { kind: "malformed" };
    mtimeMs = st.mtimeMs;
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(LOCK_MAX_BYTES);
    while (total <= LOCK_MAX_BYTES) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, LOCK_MAX_BYTES + 1 - total), null);
      if (n <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
      total += n;
    }
    if (total > LOCK_MAX_BYTES) return { kind: "malformed" };
    raw = Buffer.concat(chunks, total).toString("utf8");
  } finally {
    closeSync(fd);
  }
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "empty" };
  if (trimmed.startsWith("{")) {
    try {
      const o = JSON.parse(trimmed);
      if (
        o &&
        typeof o === "object" &&
        o.version === 1 &&
        Number.isInteger(o.pid) &&
        o.pid > 0 &&
        o.pid <= 2147483647 &&
        typeof o.cmdline === "string" &&
        typeof o.startedAt === "number" &&
        typeof o.heartbeatAt === "number"
      ) {
        return { kind: "v1", data: o as LockfileV1 };
      }
    } catch {
      // fall through
    }
    return { kind: "malformed" };
  }
  const n = Number.parseInt(trimmed, 10);
  return n > 0 && n <= 2147483647 && String(n) === trimmed
    ? { kind: "legacy", pid: n, mtime: mtimeMs }
    : { kind: "malformed" };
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
  if (parsed.kind === "empty" || parsed.kind === "malformed") return "block";
  if (
    parsed.kind === "v1" &&
    parsed.data.bootId &&
    deps.bootId &&
    parsed.data.bootId !== deps.bootId
  ) {
    return "reclaim";
  }
  return deps.pidAlive(parsed.kind === "legacy" ? parsed.pid : parsed.data.pid)
    ? "block"
    : "reclaim";
}

const isMissing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";

function sameFile(path: string, expected: { dev: number; ino: number }): boolean {
  const actual = lstatSync(path, { throwIfNoEntry: false });
  return !!actual && actual.isFile() && actual.dev === expected.dev && actual.ino === expected.ino;
}

function safeUnlinkIfSame(
  path: string,
  expected: { dev: number; ino: number } | undefined,
  quiet = false,
): void {
  if (!expected || !sameFile(path, expected)) return;
  try {
    unlinkSync(path);
  } catch (err) {
    if (!quiet && !isMissing(err)) throw err;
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
    const lockName = opts.lockName ?? LOCK_NAME;
    if (!lockName || lockName === "." || lockName === ".." || /[/\\:\0]/.test(lockName)) {
      throw new LockAcquireError(`Invalid lock file name: ${lockName}`);
    }
    this.repoRoot = repoRoot;
    this.dir = opts.inStateDir ? join(repoRoot, ".pulse") : repoRoot;
    this.path = join(this.dir, lockName);
    this.now = opts.now ?? Date.now;
    this.getBootId = opts.bootId ?? detectBootId;
  }

  private readParsed(filePath: string): { stat: Stats; parsed: ParsedLockfile } | null {
    const stat = lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile()) throw new LockAcquireError("Unsafe watch lock type");
    try {
      return { stat, parsed: parseLockfile(filePath) };
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
  }

  private checkBlocked(parsed: ParsedLockfile): void {
    const decision = decide(parsed, {
      pidAlive: this.opts.pidAlive ?? pidAlive,
      bootId: this.getBootId(),
      now: this.now,
      heartbeatStaleMs: this.opts.heartbeatStaleMs ?? STALE_MS,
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
    if (this.opts.inStateDir) {
      const legacy = this.readParsed(join(this.repoRoot, LOCK_NAME));
      if (legacy) this.checkBlocked(legacy.parsed);
    }
    if (this.opts.inStateDir || basename(this.dir) === ".pulse")
      checkStateDirectory(this.dir, true);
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
        safeUnlinkIfSame(tmp, fstatSync(fd), true);
      }
      if (this.opts.registerSignals === true)
        this.unregisterSignals = registerRelease(() => this.release());
      this.heartbeatTimer = setInterval(
        () => this.tick(),
        this.opts.heartbeatIntervalMs ?? HEARTBEAT_MS,
      );
      this.heartbeatTimer.unref();
    } catch (err) {
      if (this.fd === null) closeSync(fd);
      else this.release();
      throw err;
    }
  }

  private publish(tmp: string): void {
    for (let i = 0; i < 16; i++) {
      try {
        linkSync(tmp, this.path);
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      const existing = this.readParsed(this.path);
      if (!existing) continue;
      this.checkBlocked(existing.parsed);
      this.removeStale(tmp, existing.stat, existing.parsed);
    }
    throw new LockAcquireError("Watch lock contention");
  }

  private canReclaimGuard(
    guard: string,
    st: { dev: number; ino: number; mtimeMs: number },
  ): boolean {
    let parsed: ParsedLockfile;
    try {
      parsed = parseLockfile(guard);
    } catch (err) {
      return isMissing(err);
    }
    const stale = this.opts.heartbeatStaleMs ?? STALE_MS;
    if (parsed.kind === "empty" || parsed.kind === "malformed")
      return this.now() - st.mtimeMs > stale;
    return (
      decide(parsed, { pidAlive: this.opts.pidAlive ?? pidAlive, bootId: this.getBootId() }) ===
        "reclaim" || this.now() - st.mtimeMs > stale
    );
  }

  private acquireReclaimGuard(tmp: string, guard: string): void {
    for (let i = 0; i < 4; i++) {
      try {
        linkSync(tmp, guard);
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      const st = lstatSync(guard, { throwIfNoEntry: false });
      if (!st) continue;
      if (!st.isFile()) throw new LockAcquireError("Unsafe watch lock recovery guard.");
      if (!this.canReclaimGuard(guard, st)) throw new LockAcquireError(RECLAIM_MSG);
      safeUnlinkIfSame(guard, st);
    }
    throw new LockAcquireError(RECLAIM_MSG);
  }

  private removeStale(
    tmp: string,
    stat: { dev: number; ino: number },
    parsed: ParsedLockfile,
  ): void {
    const guard = `${this.path}.reclaim.${stat.dev}.${stat.ino}`;
    this.acquireReclaimGuard(tmp, guard);
    try {
      if (!sameFile(this.path, stat)) return;
      const cur = this.readParsed(this.path);
      if (cur && JSON.stringify(cur.parsed) === JSON.stringify(parsed))
        safeUnlinkIfSame(this.path, stat);
    } finally {
      safeUnlinkIfSame(guard, lstatSync(tmp, { throwIfNoEntry: false }), true);
    }
  }

  private ownsLock(): boolean {
    if (this.fd === null || !this.lastState) return false;
    try {
      if (!sameFile(this.path, fstatSync(this.fd))) return false;
      const parsed = parseLockfile(this.path);
      return (
        parsed.kind === "v1" &&
        parsed.data.owner === this.lastState.owner &&
        parsed.data.pid === process.pid
      );
    } catch {
      return false;
    }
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
    } catch (err) {
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.failure = err instanceof Error ? err : new Error(String(err));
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
        } catch (err) {
          if (!isMissing(err)) throw err;
        }
      }
    } finally {
      const fd = this.fd;
      this.fd = null;
      this.lastState = null;
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}
