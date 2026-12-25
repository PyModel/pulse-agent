// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ROTATE_LINE_THRESHOLD, readHistory, recordRun } from "../../src/core/history.js";
import { type GitSnapshot, type JobResult, RunReport } from "../../src/core/models.js";
import * as state from "../../src/core/state.js";
import { PulseLock } from "../../src/core/watcher.js";

const SNAP: GitSnapshot = { clean: true, branch: "main", hasRemote: true, ahead: 0 };

function mkResult(
  name: string,
  status: JobResult["status"],
  attempts = 1,
  errorLog = "",
): JobResult {
  return { name, status, attempts, driver: null, errorLog, skipReason: null, filesModified: false };
}

function mkReport(...results: JobResult[]) {
  return new RunReport(results, "claude");
}

describe("history.recordRun", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = join(tmpdir(), `pulse-history-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tmp, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("collapses 100 consecutive identical passes into one ongoing entry", () => {
    for (let i = 0; i < 100; i++) {
      recordRun(mkReport(mkResult("lint", "passed")), {
        repoRoot: tmp,
        agent: "claude",
        snap: SNAP,
        commitSha: null,
      });
    }

    const view = readHistory(tmp);
    expect(view.finalized).toHaveLength(0);
    expect(view.ongoing).toHaveLength(1);
    expect(view.ongoing[0]?.runs).toBe(100);
    expect(view.ongoing[0]?.status).toBe("passed");
    // Log file should not exist (no streak ever broke)
    expect(existsSync(join(tmp, ".pulse", "history.jsonl"))).toBe(false);
  });

  it("flushes prior streak when status changes", () => {
    recordRun(mkReport(mkResult("lint", "passed")), {
      repoRoot: tmp,
      agent: "claude",
      snap: SNAP,
      commitSha: null,
    });
    recordRun(mkReport(mkResult("lint", "passed")), {
      repoRoot: tmp,
      agent: "claude",
      snap: SNAP,
      commitSha: null,
    });
    // Now a fix happens
    recordRun(mkReport({ ...mkResult("lint", "passed", 2), filesModified: true }), {
      repoRoot: tmp,
      agent: "claude",
      snap: SNAP,
      commitSha: "abc123",
    });

    const view = readHistory(tmp);
    expect(view.finalized).toHaveLength(1);
    expect(view.finalized[0]?.status).toBe("passed");
    expect(view.finalized[0]?.runs).toBe(2);
    expect(view.ongoing).toHaveLength(1);
    expect(view.ongoing[0]?.status).toBe("fixed");
    expect(view.ongoing[0]?.commitSha).toBe("abc123");
  });

  it("treats different errorFirstLine as a new streak", () => {
    recordRun(mkReport(mkResult("test", "escalated", 3, "Error: missing import")), {
      repoRoot: tmp,
      agent: "claude",
      snap: SNAP,
      commitSha: null,
    });
    recordRun(mkReport(mkResult("test", "escalated", 3, "Error: missing import")), {
      repoRoot: tmp,
      agent: "claude",
      snap: SNAP,
      commitSha: null,
    });
    recordRun(mkReport(mkResult("test", "escalated", 3, "Error: type mismatch")), {
      repoRoot: tmp,
      agent: "claude",
      snap: SNAP,
      commitSha: null,
    });

    const view = readHistory(tmp);
    expect(view.finalized).toHaveLength(1);
    expect(view.finalized[0]?.runs).toBe(2);
    expect(view.finalized[0]?.errorFirstLine).toBe("Error: missing import");
    expect(view.ongoing[0]?.errorFirstLine).toBe("Error: type mismatch");
    expect(view.ongoing[0]?.runs).toBe(1);
  });

  it("ignores skipped jobs", () => {
    const result: JobResult = {
      name: "deploy",
      status: "skipped",
      attempts: 0,
      driver: null,
      errorLog: "",
      skipReason: "infra",
      filesModified: false,
    };
    recordRun(mkReport(result), {
      repoRoot: tmp,
      agent: "claude",
      snap: SNAP,
      commitSha: null,
    });
    const view = readHistory(tmp);
    expect(view.finalized).toHaveLength(0);
    expect(view.ongoing).toHaveLength(0);
  });

  it("distinguishes a fixed job from one rechecked after a fix", () => {
    recordRun(
      mkReport(
        { ...mkResult("typecheck", "passed", 2), filesModified: true },
        mkResult("unrelated", "passed", 2),
      ),
      {
        repoRoot: tmp,
        agent: "claude",
        snap: SNAP,
        commitSha: "deadbeef",
      },
    );
    const view = readHistory(tmp);
    expect(view.ongoing[0]?.status).toBe("fixed");
    expect(view.ongoing[0]?.commitSha).toBe("deadbeef");
    expect(view.ongoing[1]).toMatchObject({ status: "passed", commitSha: null });
  });

  it("filters by job name on read", () => {
    recordRun(mkReport(mkResult("lint", "passed"), mkResult("test", "passed")), {
      repoRoot: tmp,
      agent: "claude",
      snap: SNAP,
      commitSha: null,
    });
    recordRun(mkReport({ ...mkResult("lint", "passed", 2), filesModified: true }), {
      repoRoot: tmp,
      agent: "claude",
      snap: SNAP,
      commitSha: null,
    });

    const view = readHistory(tmp, { job: "lint" });
    expect(view.finalized.every((e) => e.job === "lint")).toBe(true);
    expect(view.ongoing.every((e) => e.job === "lint")).toBe(true);
  });

  it("rotates the log file when it exceeds the line threshold", () => {
    const dir = join(tmp, ".pulse");
    mkdirSync(dir, { recursive: true });
    const log = join(dir, "history.jsonl");
    const padding =
      `${JSON.stringify({ v: 1, job: "x", status: "passed", agent: null, attempts: 1, errorFirstLine: null, branch: null, commitSha: null, runs: 1, firstAt: "2026-01-01T00:00:00.000Z", lastAt: "2026-01-01T00:00:00.000Z" })}\n`.repeat(
        ROTATE_LINE_THRESHOLD,
      );
    writeFileSync(log, padding);

    // Trigger any append by making a streak break
    recordRun(mkReport(mkResult("lint", "passed")), {
      repoRoot: tmp,
      agent: "claude",
      snap: SNAP,
      commitSha: null,
    });
    recordRun(mkReport(mkResult("lint", "escalated", 3, "boom")), {
      repoRoot: tmp,
      agent: "claude",
      snap: SNAP,
      commitSha: null,
    });

    expect(existsSync(join(dir, "history.1.jsonl"))).toBe(true);
  });

  const record = (name = "lint") =>
    recordRun(mkReport(mkResult(name, "passed")), {
      repoRoot: tmp,
      agent: "claude",
      snap: SNAP,
      commitSha: null,
    });

  it.each(["history-head.json", "history.jsonl", "history.1.jsonl"])(
    "preserves and reports corrupt %s",
    (file) => {
      const dir = join(tmp, ".pulse");
      mkdirSync(dir);
      const target = join(dir, file);
      writeFileSync(target, "not valid json {{{");
      expect(() => record()).toThrow(/history/i);
      expect(() => readHistory(tmp)).toThrow(/history/i);
      expect(readFileSync(target, "utf8")).toBe("not valid json {{{");
    },
  );

  it("rejects symlinked state directories", () => {
    symlinkSync(tmp, join(tmp, ".pulse"));
    expect(() => record()).toThrow();
    expect(existsSync(join(tmp, "history-head.json"))).toBe(false);
  });

  it("preserves the destination of a head symlink", () => {
    const dir = join(tmp, ".pulse");
    mkdirSync(dir);
    const target = join(tmp, "other");
    writeFileSync(target, "unrelated");
    symlinkSync(target, join(dir, "history-head.json"));
    expect(() => record()).toThrow();
    expect(readFileSync(target, "utf8")).toBe("unrelated");
  });

  it("rejects overlapping writers and releases the lock on error", () => {
    expect(() =>
      recordRun(mkReport(mkResult("lint", "passed")), {
        agent: "claude",
        repoRoot: tmp,
        snap: SNAP,
        commitSha: null,
        now: () => {
          record("overlap");
          return new Date();
        },
      }),
    ).toThrow(/lock|already running/i);
    record();
    expect(readHistory(tmp).ongoing.map((item) => item.job)).toEqual(["lint"]);
  });

  it("preserves job names that collide with Object keys", () => {
    record("__proto__");
    record("constructor");
    expect(
      readHistory(tmp)
        .ongoing.map((item) => item.job)
        .sort(),
    ).toEqual(["__proto__", "constructor"]);
  });

  it("replays a partial write without appending the same streak twice", () => {
    record();
    const replace = state.replaceState;
    const spy = vi.spyOn(state, "replaceState").mockImplementation((path, content) => {
      if (path.endsWith("history-head.json")) throw new Error("simulated disk full");
      replace(path, content);
    });
    try {
      expect(() =>
        recordRun(mkReport(mkResult("lint", "failed")), {
          repoRoot: tmp,
          agent: "claude",
          snap: SNAP,
          commitSha: null,
        }),
      ).toThrow("simulated disk full");
      expect(() => readHistory(tmp)).toThrow(/Incomplete history/);
    } finally {
      spy.mockRestore();
    }
    record("other");
    const view = readHistory(tmp, { job: "lint" });
    expect(view.finalized.map((item) => item.status)).toEqual(["passed"]);
    expect(view.ongoing.map((item) => item.status)).toEqual(["escalated"]);
    expect(existsSync(join(tmp, ".pulse", "history-pending.json"))).toBe(false);
  });

  it("never truncates an existing backup when rotation fails", () => {
    record();
    const backup = join(tmp, ".pulse", "history.1.jsonl");
    const log = join(tmp, ".pulse", "history.jsonl");
    const line = `${JSON.stringify(readHistory(tmp).ongoing[0])}\n`;
    writeFileSync(backup, line);
    writeFileSync(log, line.repeat(ROTATE_LINE_THRESHOLD));
    const replace = state.replaceState;
    const spy = vi.spyOn(state, "replaceState").mockImplementation((path, content) => {
      if (path === backup) throw new Error("rotation denied");
      replace(path, content);
    });
    try {
      expect(() =>
        recordRun(mkReport(mkResult("lint", "failed")), {
          repoRoot: tmp,
          agent: "claude",
          snap: SNAP,
          commitSha: null,
        }),
      ).toThrow("rotation denied");
      expect(readFileSync(backup, "utf8")).toBe(line);
      expect(readFileSync(log, "utf8")).toBe(line.repeat(ROTATE_LINE_THRESHOLD));
    } finally {
      spy.mockRestore();
    }
    record("other");
    expect(readHistory(tmp).finalized).toHaveLength(ROTATE_LINE_THRESHOLD + 1);
  });

  it("writes head as pretty JSON with schema version", () => {
    recordRun(mkReport(mkResult("lint", "passed")), {
      repoRoot: tmp,
      agent: "claude",
      snap: SNAP,
      commitSha: null,
    });
    const head = JSON.parse(readFileSync(join(tmp, ".pulse", "history-head.json"), "utf-8"));
    expect(head.v).toBe(1);
    expect(head.jobs.lint).toBeDefined();
  });

  it("reads history lock-free on read-only .pulse directory and while lock is held (R42, EN9)", () => {
    record("lint");
    const pulseDir = join(tmp, ".pulse");

    // Works while another writer holds .pulse/.pulse.lock
    const lock = new PulseLock(pulseDir, { registerSignals: false });
    lock.acquire();
    try {
      const view = readHistory(tmp);
      expect(view.ongoing.map((e) => e.job)).toEqual(["lint"]);
    } finally {
      lock.release();
    }

    // Works on chmod 0555 read-only .pulse directory
    if (process.getuid && process.getuid() !== 0) {
      chmodSync(pulseDir, 0o555);
      try {
        const view = readHistory(tmp);
        expect(view.ongoing.map((e) => e.job)).toEqual(["lint"]);
      } finally {
        chmodSync(pulseDir, 0o700);
      }
    }
  });

  it("strips ANSI/OSC/CR control sequences from errorFirstLine and preserves distinct fix commits (R43)", () => {
    recordRun(
      mkReport(
        mkResult(
          "unit",
          "escalated",
          2,
          "\x1b]0;spoof\x07\x1b[31mFAIL\x1b[0m: bad input\r\nstack line 2",
        ),
      ),
      { repoRoot: tmp, agent: "claude", snap: SNAP, commitSha: null },
    );
    expect(readHistory(tmp, { job: "unit" }).ongoing[0]?.errorFirstLine).toBe("FAIL: bad input");

    // Two consecutive fixed runs with distinct commit SHAs must NOT merge
    recordRun(mkReport({ ...mkResult("lint", "passed", 2), filesModified: true }), {
      repoRoot: tmp,
      agent: "claude",
      snap: SNAP,
      commitSha: "aaaa1111",
    });
    recordRun(mkReport({ ...mkResult("lint", "passed", 2), filesModified: true }), {
      repoRoot: tmp,
      agent: "claude",
      snap: SNAP,
      commitSha: "bbbb2222",
    });
    const lintView = readHistory(tmp, { job: "lint" });
    expect(lintView.finalized).toHaveLength(1);
    expect(lintView.finalized[0]?.commitSha).toBe("aaaa1111");
    expect(lintView.ongoing[0]?.commitSha).toBe("bbbb2222");
  });
});
