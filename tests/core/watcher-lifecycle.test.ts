import { getEventListeners } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AbortedError,
  PulseLock,
  fileSnapshot,
  waitForChangeThenIdle,
} from "../../src/core/watcher.js";

describe("watch ownership", () => {
  let root: string;
  let path: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pulse-watch-"));
    path = join(root, ".pulse.lock");
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });
  it("rejects aborted waits without polling again across 1000 cycles", async () => {
    for (let i = 0; i < 1000; i++) {
      const controller = new AbortController();
      const waiting = waitForChangeThenIdle(root, { pollInterval: 60 }, controller.signal);
      controller.abort();
      const rejection = expect(waiting).rejects.toBeInstanceOf(AbortedError);
      const pending = vi.getTimerCount();
      await vi.advanceTimersByTimeAsync(60000);
      await rejection;
      expect(pending).toBe(0);
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    }
  });
  it("restores process listeners on release", () => {
    const signals = ["SIGINT", "SIGTERM", "SIGHUP", "exit", "uncaughtException"];
    const counts = () => signals.map((s) => process.listenerCount(s));
    const baseline = counts();
    const lock = new PulseLock(root);
    lock.acquire();
    lock.release();
    expect(counts()).toEqual(baseline);
  });
  it("preserves replacement even with same PID and heartbeat", () => {
    const lock = new PulseLock(root, { registerSignals: false, heartbeatIntervalMs: 5 });
    lock.acquire();
    const replacement = JSON.stringify({
      version: 1,
      pid: process.pid,
      cmdline: "pulse",
      startedAt: 0,
      heartbeatAt: 0,
    });
    writeFileSync(path, replacement);
    vi.advanceTimersByTime(5);
    lock.release();
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(replacement);
  });
  it("never lets an unacquired lock release an owned one", () => {
    const lock = new PulseLock(root, { registerSignals: false });
    lock.acquire();
    new PulseLock(root).release();
    const retained = existsSync(path);
    lock.release();
    expect(retained).toBe(true);
  });
  it("ignores directory symlink loops", () => {
    writeFileSync(join(root, "a"), "a");
    symlinkSync(root, join(root, "loop"));
    expect([...fileSnapshot(root).keys()]).toEqual(["a"]);
  });
  it("reports a missing watch root", () => {
    expect(() => fileSnapshot(join(root, "gone"))).toThrow(/ENOENT/);
  });
  it("preserves a symlink in the lock position", () => {
    writeFileSync(join(root, "other"), "unknown");
    symlinkSync(join(root, "other"), path);
    const lock = new PulseLock(root, { registerSignals: false });
    try {
      expect(() => lock.acquire()).toThrow();
    } finally {
      lock.release();
    }
    expect(readFileSync(path, "utf8")).toBe("unknown");
  });
});

it("detects an edit made while CI was running before the idle wait", async () => {
  const root = mkdtempSync(join(tmpdir(), "pulse-during-"));
  const controller = new AbortController();
  try {
    const baseline = fileSnapshot(root);
    writeFileSync(join(root, "changed.ts"), "updated");
    const watch = waitForChangeThenIdle(root, { debounceSeconds: 0 }, controller.signal, baseline);
    const result = await Promise.race([
      watch.then(
        () => "change",
        () => "aborted",
      ),
      Promise.resolve().then(() => "missed"),
    ]);
    expect(result).toBe("change");
  } finally {
    controller.abort();
    rmSync(root, { recursive: true, force: true });
  }
});
