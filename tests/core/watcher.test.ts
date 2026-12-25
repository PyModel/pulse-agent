// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AbortedError,
  type CmdlineProbe,
  LockAcquireError,
  type LockfileV1,
  type PidChecker,
  PulseLock,
  type PulseLockOptions,
  type Signaler,
  decide,
  fileSnapshot,
  fileSnapshotAsync,
  parseLockfile,
  shouldIgnore,
} from "../../src/core/watcher.js";

describe("shouldIgnore", () => {
  it("ignores node_modules", () => {
    expect(shouldIgnore("/repo/node_modules/foo.js", "/repo")).toBe(true);
  });

  it("ignores .git directory", () => {
    expect(shouldIgnore("/repo/.git/config", "/repo")).toBe(true);
  });

  it("ignores hidden files", () => {
    expect(shouldIgnore("/repo/.secret", "/repo")).toBe(true);
  });

  it("keeps .gitlab-ci.yml", () => {
    expect(shouldIgnore("/repo/.gitlab-ci.yml", "/repo")).toBe(false);
  });

  it("keeps .gitignore", () => {
    expect(shouldIgnore("/repo/.gitignore", "/repo")).toBe(false);
  });

  it("keeps .github directory contents", () => {
    expect(shouldIgnore("/repo/.github/workflows/ci.yml", "/repo")).toBe(false);
  });

  it("ignores .pulse.lock", () => {
    expect(shouldIgnore("/repo/.pulse.lock", "/repo")).toBe(true);
  });

  it("ignores .pulse.lock.tmp", () => {
    expect(shouldIgnore("/repo/.pulse.lock.tmp", "/repo")).toBe(true);
  });

  it("keeps normal files", () => {
    expect(shouldIgnore("/repo/src/index.ts", "/repo")).toBe(false);
  });

  it("ignores __pycache__", () => {
    expect(shouldIgnore("/repo/__pycache__/foo.pyc", "/repo")).toBe(true);
  });

  it("ignores dist directory", () => {
    expect(shouldIgnore("/repo/dist/index.js", "/repo")).toBe(true);
  });
});

describe("fileSnapshot", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = join(tmpdir(), `pulse-snap-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tmp, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("includes normal files", () => {
    writeFileSync(join(tmp, "index.ts"), "export {}");
    const snap = fileSnapshot(tmp);
    expect(snap.has("index.ts")).toBe(true);
  });

  it("excludes node_modules", () => {
    mkdirSync(join(tmp, "node_modules", "foo"), { recursive: true });
    writeFileSync(join(tmp, "node_modules", "foo", "index.js"), "");
    const snap = fileSnapshot(tmp);
    expect([...snap.keys()].some((k) => k.includes("node_modules"))).toBe(false);
  });

  it("excludes hidden files except allowlist", () => {
    writeFileSync(join(tmp, ".secret"), "hidden");
    writeFileSync(join(tmp, ".gitignore"), "dist/");
    const snap = fileSnapshot(tmp);
    expect(snap.has(".secret")).toBe(false);
    expect(snap.has(".gitignore")).toBe(true);
  });

  it("detects file changes via mtime/size", () => {
    writeFileSync(join(tmp, "file.txt"), "v1");
    const snap1 = fileSnapshot(tmp);
    const entry1 = snap1.get("file.txt");
    expect(entry1).toBeDefined();

    writeFileSync(join(tmp, "file.txt"), "version two, longer");
    const snap2 = fileSnapshot(tmp);
    const entry2 = snap2.get("file.txt");
    expect(entry2).toBeDefined();
    expect(entry2?.[1]).not.toBe(entry1?.[1]);
  });
});

// --------------------------------------------------------------------------
// PulseLock
// --------------------------------------------------------------------------

const PULSE_CMDLINE = "/usr/bin/node /home/user/.bun/bin/pulse run --watch";
const NON_PULSE_CMDLINE = "/bin/bash";

type Deps = {
  now: () => number;
  pidAlive: PidChecker;
  probeCmdline: CmdlineProbe;
  signal?: Signaler;
};

function mkLock(repoRoot: string, deps: Deps, overrides: Partial<PulseLockOptions> = {}) {
  return new PulseLock(repoRoot, {
    now: deps.now,
    pidAlive: deps.pidAlive,
    probeCmdline: deps.probeCmdline,
    signal: deps.signal,
    registerSignals: false,
    ...overrides,
  });
}

function writeLegacy(path: string, pid: number): void {
  writeFileSync(path, String(pid));
}

function writeV1(path: string, data: LockfileV1): void {
  writeFileSync(path, JSON.stringify(data));
}

describe("parseLockfile", () => {
  let tmp: string;
  let path: string;

  beforeEach(() => {
    tmp = join(tmpdir(), `pulse-parse-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tmp, { recursive: true });
    path = join(tmp, ".pulse.lock");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("parses v1 JSON", () => {
    const data: LockfileV1 = {
      version: 1,
      pid: 42,
      cmdline: "pulse",
      startedAt: 1000,
      heartbeatAt: 2000,
    };
    writeV1(path, data);
    const parsed = parseLockfile(path);
    expect(parsed.kind).toBe("v1");
    if (parsed.kind === "v1") expect(parsed.data.pid).toBe(42);
  });

  it("parses legacy plain integer", () => {
    writeLegacy(path, 12345);
    const parsed = parseLockfile(path);
    expect(parsed.kind).toBe("legacy");
    if (parsed.kind === "legacy") expect(parsed.pid).toBe(12345);
  });

  it("returns empty for empty file", () => {
    writeFileSync(path, "");
    const parsed = parseLockfile(path);
    expect(parsed.kind).toBe("empty");
  });

  it("returns empty for whitespace-only file", () => {
    writeFileSync(path, "   \n  ");
    const parsed = parseLockfile(path);
    expect(parsed.kind).toBe("empty");
  });

  it("returns malformed for partial JSON", () => {
    writeFileSync(path, "{partial");
    const parsed = parseLockfile(path);
    expect(parsed.kind).toBe("malformed");
  });

  it("returns malformed for JSON with wrong shape", () => {
    writeFileSync(path, JSON.stringify({ version: 2, pid: 1 }));
    const parsed = parseLockfile(path);
    expect(parsed.kind).toBe("malformed");
  });

  it("returns malformed for non-JSON non-integer", () => {
    writeFileSync(path, "hello");
    const parsed = parseLockfile(path);
    expect(parsed.kind).toBe("malformed");
  });
});

describe("decide", () => {
  const now = () => 1_000_000;

  it("blocks on malformed owner", () => {
    expect(
      decide(
        { kind: "malformed" },
        {
          now,
          pidAlive: () => true,
          probeCmdline: () => PULSE_CMDLINE,
          heartbeatStaleMs: 30_000,
          legacyStaleAgeMs: 600_000,
        },
      ),
    ).toBe("block");
  });

  it("blocks on empty owner", () => {
    expect(
      decide(
        { kind: "empty" },
        {
          now,
          pidAlive: () => true,
          probeCmdline: () => PULSE_CMDLINE,
          heartbeatStaleMs: 30_000,
          legacyStaleAgeMs: 600_000,
        },
      ),
    ).toBe("block");
  });

  it("legacy: reclaims when pid dead", () => {
    expect(
      decide(
        { kind: "legacy", pid: 42, mtime: now() - 1000 },
        {
          now,
          pidAlive: () => false,
          probeCmdline: () => PULSE_CMDLINE,
          heartbeatStaleMs: 30_000,
          legacyStaleAgeMs: 600_000,
        },
      ),
    ).toBe("reclaim");
  });

  it("legacy: blocks live pid despite unrelated cmdline", () => {
    expect(
      decide(
        { kind: "legacy", pid: 42, mtime: now() - 1000 },
        {
          now,
          pidAlive: () => true,
          probeCmdline: () => NON_PULSE_CMDLINE,
          heartbeatStaleMs: 30_000,
          legacyStaleAgeMs: 600_000,
        },
      ),
    ).toBe("block");
  });

  it("legacy: blocks live pid despite old mtime", () => {
    expect(
      decide(
        { kind: "legacy", pid: 42, mtime: now() - 700_000 },
        {
          now,
          pidAlive: () => true,
          probeCmdline: () => PULSE_CMDLINE,
          heartbeatStaleMs: 30_000,
          legacyStaleAgeMs: 600_000,
        },
      ),
    ).toBe("block");
  });

  it("legacy: blocks when fresh, alive, pulse-like", () => {
    expect(
      decide(
        { kind: "legacy", pid: 42, mtime: now() - 10_000 },
        {
          now,
          pidAlive: () => true,
          probeCmdline: () => PULSE_CMDLINE,
          heartbeatStaleMs: 30_000,
          legacyStaleAgeMs: 600_000,
        },
      ),
    ).toBe("block");
  });

  it("v1: reclaims when pid dead", () => {
    expect(
      decide(
        {
          kind: "v1",
          data: {
            version: 1,
            pid: 42,
            cmdline: PULSE_CMDLINE,
            startedAt: 0,
            heartbeatAt: now() - 1000,
          },
        },
        {
          now,
          pidAlive: () => false,
          probeCmdline: () => PULSE_CMDLINE,
          heartbeatStaleMs: 30_000,
          legacyStaleAgeMs: 600_000,
        },
      ),
    ).toBe("reclaim");
  });

  it("v1: blocks live pid despite mismatched cmdline", () => {
    expect(
      decide(
        {
          kind: "v1",
          data: {
            version: 1,
            pid: 42,
            cmdline: PULSE_CMDLINE,
            startedAt: 0,
            heartbeatAt: now() - 1000,
          },
        },
        {
          now,
          pidAlive: () => true,
          probeCmdline: () => NON_PULSE_CMDLINE,
          heartbeatStaleMs: 30_000,
          legacyStaleAgeMs: 600_000,
        },
      ),
    ).toBe("block");
  });

  it("v1: blocks live pid despite stale heartbeat", () => {
    expect(
      decide(
        {
          kind: "v1",
          data: {
            version: 1,
            pid: 42,
            cmdline: PULSE_CMDLINE,
            startedAt: 0,
            heartbeatAt: now() - 60_000,
          },
        },
        {
          now,
          pidAlive: () => true,
          probeCmdline: () => PULSE_CMDLINE,
          heartbeatStaleMs: 30_000,
          legacyStaleAgeMs: 600_000,
        },
      ),
    ).toBe("block");
  });

  it("v1: blocks when fresh heartbeat", () => {
    expect(
      decide(
        {
          kind: "v1",
          data: {
            version: 1,
            pid: 42,
            cmdline: PULSE_CMDLINE,
            startedAt: 0,
            heartbeatAt: now() - 5_000,
          },
        },
        {
          now,
          pidAlive: () => true,
          probeCmdline: () => PULSE_CMDLINE,
          heartbeatStaleMs: 30_000,
          legacyStaleAgeMs: 600_000,
        },
      ),
    ).toBe("block");
  });

  it("v1: blocks when cmdline probe returns null (cannot prove recycled)", () => {
    expect(
      decide(
        {
          kind: "v1",
          data: {
            version: 1,
            pid: 42,
            cmdline: PULSE_CMDLINE,
            startedAt: 0,
            heartbeatAt: now() - 5_000,
          },
        },
        {
          now,
          pidAlive: () => true,
          probeCmdline: () => null,
          heartbeatStaleMs: 30_000,
          legacyStaleAgeMs: 600_000,
        },
      ),
    ).toBe("block");
  });
});

describe("PulseLock acquire/release", () => {
  let tmp: string;
  let lockPath: string;

  beforeEach(() => {
    tmp = join(tmpdir(), `pulse-lock-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tmp, { recursive: true });
    lockPath = join(tmp, ".pulse.lock");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("fresh acquire writes v1 JSON with required fields", () => {
    const lock = mkLock(tmp, {
      now: () => 1_000_000,
      pidAlive: () => false,
      probeCmdline: () => PULSE_CMDLINE,
    });
    lock.acquire();
    const body = JSON.parse(readFileSync(lockPath, "utf-8"));
    expect(body.version).toBe(1);
    expect(body.pid).toBe(process.pid);
    expect(typeof body.cmdline).toBe("string");
    expect(body.startedAt).toBe(1_000_000);
    expect(body.heartbeatAt).toBe(1_000_000);
    lock.release();
  });

  it("acquire reclaims lockfile with dead pid", () => {
    writeV1(lockPath, {
      version: 1,
      pid: 42,
      cmdline: PULSE_CMDLINE,
      startedAt: 0,
      heartbeatAt: 0,
    });
    const lock = mkLock(tmp, {
      now: () => 1_000_000,
      pidAlive: () => false,
      probeCmdline: () => PULSE_CMDLINE,
    });
    expect(() => lock.acquire()).not.toThrow();
    const body = JSON.parse(readFileSync(lockPath, "utf-8"));
    expect(body.pid).toBe(process.pid);
    lock.release();
  });

  it("acquire preserves lockfile with potentially recycled pid", () => {
    writeV1(lockPath, {
      version: 1,
      pid: 42,
      cmdline: PULSE_CMDLINE,
      startedAt: 0,
      heartbeatAt: 0,
    });
    const lock = mkLock(tmp, {
      now: () => 1_000_000,
      pidAlive: () => true,
      probeCmdline: () => NON_PULSE_CMDLINE,
    });
    const before = readFileSync(lockPath, "utf8");
    expect(() => lock.acquire()).toThrow(LockAcquireError);
    lock.release();
    expect(readFileSync(lockPath, "utf8")).toBe(before);
  });

  it("acquire never signals a stale live PID with SIGTERM", () => {
    writeV1(lockPath, {
      version: 1,
      pid: 42,
      cmdline: PULSE_CMDLINE,
      startedAt: 0,
      heartbeatAt: 0,
    });
    let alive = true;
    const sigCalls: Array<[number, NodeJS.Signals | 0]> = [];
    const lock = mkLock(tmp, {
      now: () => 1_000_000,
      pidAlive: () => alive,
      probeCmdline: () => PULSE_CMDLINE,
      signal: (pid, sig) => {
        sigCalls.push([pid, sig]);
        if (sig === "SIGTERM") alive = false;
      },
    });
    const before = readFileSync(lockPath, "utf8");
    expect(() => lock.acquire()).toThrow(LockAcquireError);
    lock.release();
    expect(readFileSync(lockPath, "utf8")).toBe(before);
    expect(sigCalls).toEqual([]);
  });

  it("acquire never escalates to SIGKILL when heartbeat stalls", () => {
    writeV1(lockPath, {
      version: 1,
      pid: 42,
      cmdline: PULSE_CMDLINE,
      startedAt: 0,
      heartbeatAt: 0,
    });
    let alive = true;
    const sigCalls: Array<NodeJS.Signals | 0> = [];
    const lock = mkLock(
      tmp,
      {
        now: () => 1_000_000,
        pidAlive: () => alive,
        probeCmdline: () => PULSE_CMDLINE,
        signal: (_pid, sig) => {
          sigCalls.push(sig);
          if (sig === "SIGKILL") alive = false;
        },
      },
      { termGraceMs: 50, killGraceMs: 50 },
    );
    const before = readFileSync(lockPath, "utf8");
    expect(() => lock.acquire()).toThrow(LockAcquireError);
    lock.release();
    expect(readFileSync(lockPath, "utf8")).toBe(before);
    expect(sigCalls).toEqual([]);
  });

  it("acquire names live owner without suggesting SIGKILL", () => {
    writeV1(lockPath, {
      version: 1,
      pid: 42,
      cmdline: PULSE_CMDLINE,
      startedAt: 0,
      heartbeatAt: 0,
    });
    const lock = mkLock(
      tmp,
      {
        now: () => 1_000_000,
        pidAlive: () => true,
        probeCmdline: () => PULSE_CMDLINE,
        signal: () => {
          /* ignored */
        },
      },
      { termGraceMs: 20, killGraceMs: 20 },
    );
    try {
      lock.acquire();
      throw new Error("acquire should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(LockAcquireError);
      expect((err as Error).message).not.toMatch(/SIGKILL/);
      expect((err as Error).message).toMatch(/42/);
    }
  });

  it("acquire blocks on fresh heartbeat without 'delete' hint in message", () => {
    writeV1(lockPath, {
      version: 1,
      pid: 42,
      cmdline: PULSE_CMDLINE,
      startedAt: 0,
      heartbeatAt: 999_000,
    });
    const lock = mkLock(tmp, {
      now: () => 1_000_000,
      pidAlive: () => true,
      probeCmdline: () => PULSE_CMDLINE,
    });
    try {
      lock.acquire();
      throw new Error("acquire should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(LockAcquireError);
      const msg = (err as Error).message;
      expect(msg).toMatch(/42/);
      expect(msg.toLowerCase()).not.toContain("delete");
      expect(msg).not.toContain(".pulse.lock");
    }
  });

  it("acquire reclaims legacy lockfile with dead pid", () => {
    writeLegacy(lockPath, 999_999_999);
    const lock = mkLock(tmp, {
      now: () => 1_000_000,
      pidAlive: () => false,
      probeCmdline: () => PULSE_CMDLINE,
    });
    expect(() => lock.acquire()).not.toThrow();
    const body = JSON.parse(readFileSync(lockPath, "utf-8"));
    expect(body.version).toBe(1);
    expect(body.pid).toBe(process.pid);
    lock.release();
  });

  it("acquire preserves legacy lockfile with possibly recycled pid", () => {
    writeLegacy(lockPath, 42);
    const lock = mkLock(tmp, {
      now: () => 1_000_000,
      pidAlive: () => true,
      probeCmdline: () => NON_PULSE_CMDLINE,
    });
    const before = readFileSync(lockPath, "utf8");
    expect(() => lock.acquire()).toThrow(LockAcquireError);
    lock.release();
    expect(readFileSync(lockPath, "utf8")).toBe(before);
  });

  it("acquire preserves legacy live lockfile despite old mtime", async () => {
    writeLegacy(lockPath, 42);
    // Force mtime into the past
    const past = (Date.now() - 700_000) / 1000;
    (await import("node:fs")).utimesSync(lockPath, past, past);
    const lock = mkLock(tmp, {
      now: () => Date.now(),
      pidAlive: () => true,
      probeCmdline: () => PULSE_CMDLINE,
    });
    const before = readFileSync(lockPath, "utf8");
    expect(() => lock.acquire()).toThrow(LockAcquireError);
    lock.release();
    expect(readFileSync(lockPath, "utf8")).toBe(before);
  });

  it("acquire blocks legacy lockfile with fresh mtime + pulse cmdline", () => {
    writeLegacy(lockPath, 42);
    const lock = mkLock(tmp, {
      now: () => Date.now(),
      pidAlive: () => true,
      probeCmdline: () => PULSE_CMDLINE,
    });
    expect(() => lock.acquire()).toThrow(LockAcquireError);
  });

  it("acquire preserves malformed lockfile", () => {
    writeFileSync(lockPath, "{not-json");
    const lock = mkLock(tmp, {
      now: () => 1_000_000,
      pidAlive: () => true,
      probeCmdline: () => PULSE_CMDLINE,
    });
    const before = readFileSync(lockPath, "utf8");
    expect(() => lock.acquire()).toThrow(LockAcquireError);
    lock.release();
    expect(readFileSync(lockPath, "utf8")).toBe(before);
  });

  it("acquire preserves empty lockfile", () => {
    writeFileSync(lockPath, "");
    const lock = mkLock(tmp, {
      now: () => 1_000_000,
      pidAlive: () => true,
      probeCmdline: () => PULSE_CMDLINE,
    });
    const before = readFileSync(lockPath, "utf8");
    expect(() => lock.acquire()).toThrow(LockAcquireError);
    lock.release();
    expect(readFileSync(lockPath, "utf8")).toBe(before);
  });

  it("release is idempotent", () => {
    const lock = mkLock(tmp, {
      now: () => 1_000_000,
      pidAlive: () => false,
      probeCmdline: () => PULSE_CMDLINE,
    });
    lock.acquire();
    lock.release();
    expect(() => lock.release()).not.toThrow();
    expect(existsSync(lockPath)).toBe(false);
  });

  it("release does not unlink someone else's lock", () => {
    const lock = mkLock(tmp, {
      now: () => 1_000_000,
      pidAlive: () => false,
      probeCmdline: () => PULSE_CMDLINE,
    });
    lock.acquire();
    // Simulate another process replacing our lockfile
    writeV1(lockPath, {
      version: 1,
      pid: 12345,
      cmdline: PULSE_CMDLINE,
      startedAt: 0,
      heartbeatAt: 0,
    });
    lock.release();
    expect(existsSync(lockPath)).toBe(true);
    const body = JSON.parse(readFileSync(lockPath, "utf-8"));
    expect(body.pid).toBe(12345);
  });

  it("heartbeat advances heartbeatAt on its owned inode with constant padded size (R68)", async () => {
    let t = 1_000_000;
    const lock = mkLock(
      tmp,
      {
        now: () => t,
        pidAlive: () => false,
        probeCmdline: () => PULSE_CMDLINE,
      },
      { heartbeatIntervalMs: 10 },
    );
    lock.acquire();
    const size1 = statSync(lockPath).size;
    const first = JSON.parse(readFileSync(lockPath, "utf-8"));
    expect(first.heartbeatAt).toBe(1_000_000);
    expect(size1).toBe(512);
    t = 1_006_000_000;
    await new Promise((resolve) => setTimeout(resolve, 50));
    const size2 = statSync(lockPath).size;
    const second = JSON.parse(readFileSync(lockPath, "utf-8"));
    expect(second.heartbeatAt).toBeGreaterThan(first.heartbeatAt);
    expect(size2).toBe(512);
    lock.release();
  });

  it("ignores .egg-info dirs, outside paths, and unreadable subdirs in sync & async snapshots (R64, R65, R69, EN5)", async () => {
    expect(shouldIgnore("/repo/mypkg.egg-info/PKG-INFO", "/repo")).toBe(true);
    expect(shouldIgnore("/repo/mypkg.egg-info", "/repo")).toBe(true);
    expect(shouldIgnore("/outside/file.ts", "/repo")).toBe(true);
    expect(shouldIgnore("/repo/../outside.ts", "/repo")).toBe(true);

    mkdirSync(join(tmp, "demo.egg-info"), { recursive: true });
    writeFileSync(join(tmp, "demo.egg-info", "PKG-INFO"), "meta");
    writeFileSync(join(tmp, "keep.ts"), "export const x = 1;");

    const lockedDir = join(tmp, "noaccess");
    mkdirSync(lockedDir);
    writeFileSync(join(lockedDir, "secret.ts"), "nope");
    const nonRoot = process.getuid && process.getuid() !== 0;
    if (nonRoot) chmodSync(lockedDir, 0o000);
    try {
      const syncSnap = fileSnapshot(tmp);
      const asyncSnap = await fileSnapshotAsync(tmp);
      expect(syncSnap.has("keep.ts")).toBe(true);
      expect([...syncSnap.keys()].some((k) => k.includes(".egg-info"))).toBe(false);
      expect([...asyncSnap.entries()]).toEqual([...syncSnap.entries()]);

      const aborted = new AbortController();
      aborted.abort();
      await expect(fileSnapshotAsync(tmp, aborted.signal)).rejects.toBeInstanceOf(AbortedError);
    } finally {
      if (nonRoot) chmodSync(lockedDir, 0o700);
    }
  });

  it("bounds parseLockfile, rejects symlinks/FIFOs, and tolerates concurrent unlink on release (R66)", () => {
    writeFileSync(lockPath, "x".repeat(5000));
    expect(parseLockfile(lockPath)).toEqual({ kind: "malformed" });

    const realTarget = join(tmp, "target.txt");
    writeFileSync(realTarget, "123");
    rmSync(lockPath, { force: true });
    symlinkSync(realTarget, lockPath);
    expect(() => parseLockfile(lockPath)).toThrow();
    rmSync(lockPath, { force: true });

    const mk = spawnSync("mkfifo", [lockPath], { stdio: "ignore" });
    if (mk.status === 0) {
      const t0 = performance.now();
      expect(() => parseLockfile(lockPath)).toThrow(LockAcquireError);
      expect(performance.now() - t0).toBeLessThan(1000);
      rmSync(lockPath, { force: true });
    }

    const lock = mkLock(tmp, {
      now: () => 1_000_000,
      pidAlive: () => false,
      probeCmdline: () => PULSE_CMDLINE,
    });
    lock.acquire();
    unlinkSync(lockPath);
    expect(() => lock.release()).not.toThrow();
  });

  it("recovers abandoned dead-contender reclaim guards instead of deadlocking (R67)", () => {
    writeV1(lockPath, {
      version: 1,
      pid: 42,
      cmdline: PULSE_CMDLINE,
      startedAt: 0,
      heartbeatAt: 0,
    });
    const st = lstatSync(lockPath);
    const guardPath = `${lockPath}.reclaim.${st.dev}.${st.ino}`;
    writeV1(guardPath, {
      version: 1,
      pid: 777,
      cmdline: PULSE_CMDLINE,
      startedAt: 0,
      heartbeatAt: 0,
    });

    // Live contender guard still blocks
    const blocked = mkLock(tmp, {
      now: () => 1_000_000,
      pidAlive: (pid) => pid === 777,
      probeCmdline: () => PULSE_CMDLINE,
    });
    expect(() => blocked.acquire()).toThrow(/recovery in progress/i);

    // Dead contender guard is reclaimed cleanly
    const recovered = mkLock(tmp, {
      now: () => 1_000_000,
      pidAlive: () => false,
      probeCmdline: () => PULSE_CMDLINE,
    });
    expect(() => recovered.acquire()).not.toThrow();
    expect(existsSync(guardPath)).toBe(false);
    recovered.release();
  });

  it("reclaims restarted container lock with matching PID 1 when bootId differs and supports inStateDir (R39, R70, EN4)", () => {
    writeV1(lockPath, {
      version: 1,
      pid: 1,
      cmdline: PULSE_CMDLINE,
      startedAt: 0,
      heartbeatAt: 999_000,
      bootId: "container-boot-old",
    });
    expect(
      decide(parseLockfile(lockPath), {
        pidAlive: () => true,
        bootId: "container-boot-new",
      }),
    ).toBe("reclaim");

    const lock = mkLock(
      tmp,
      {
        now: () => 1_000_000,
        pidAlive: () => true,
        probeCmdline: () => PULSE_CMDLINE,
      },
      { bootId: () => "container-boot-new" },
    );
    expect(() => lock.acquire()).not.toThrow();
    const written = JSON.parse(readFileSync(lockPath, "utf8"));
    expect(written.bootId).toBe("container-boot-new");
    lock.release();

    // inStateDir auto-creates .pulse/ and places .pulse.lock inside it
    const stateLock = new PulseLock(tmp, { inStateDir: true });
    stateLock.acquire();
    expect(existsSync(join(tmp, ".pulse", ".pulse.lock"))).toBe(true);
    stateLock.release();
    expect(existsSync(join(tmp, ".pulse", ".pulse.lock"))).toBe(false);
  });
});
