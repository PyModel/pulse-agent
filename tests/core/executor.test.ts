import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { describe, expect, it } from "vitest";
import { LocalExecutor, runProcess } from "../../src/core/executor.js";
import type { CIJob } from "../../src/core/models.js";

function ciJob(script: string[]): CIJob {
  return { name: "test", stage: "test", script, image: null, sourceFile: "", skipReason: null };
}

describe("LocalExecutor", () => {
  it("executes all commands and returns exit 0", async () => {
    const exec = new LocalExecutor("/tmp", 30);
    const result = await exec.runJob(ciJob(["echo hello", "echo world"]));
    expect(result.exitCode).toBe(0);
    expect(result.log).toContain("hello");
    expect(result.log).toContain("world");
  });

  it("stops on first failing command", async () => {
    const exec = new LocalExecutor("/tmp", 30);
    const result = await exec.runJob(ciJob(["echo before", "exit 1", "echo after"]));
    expect(result.exitCode).toBe(1);
    expect(result.log).toContain("before");
    expect(result.log).not.toContain("after");
  });

  it("fails closed for empty script", async () => {
    const exec = new LocalExecutor("/tmp", 30);
    const result = await exec.runJob(ciJob([]));
    expect(result.exitCode).toBe(127);
  });

  it("sets PULSE_RUN env var", async () => {
    const exec = new LocalExecutor("/tmp", 30);
    const result = await exec.runJob(ciJob(["echo $PULSE_RUN"]));
    expect(result.exitCode).toBe(0);
    expect(result.log).toContain("1");
  });

  it("tracks duration", async () => {
    const exec = new LocalExecutor("/tmp", 30);
    const result = await exec.runJob(ciJob(["echo fast"]));
    expect(result.durationSeconds).toBeGreaterThanOrEqual(0);
    expect(result.timedOut).toBe(false);
  });

  it("handles timeout", async () => {
    const exec = new LocalExecutor("/tmp", 2);
    const result = await exec.runJob(ciJob(["sleep 60"]));
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(124);
  }, 30000);

  it("does not escalate package managers to sudo", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pulse-sentinel-"));
    const previous = process.env.PATH;
    try {
      writeFileSync(join(dir, "sudo"), "#!/bin/sh\nexit 66\n", { mode: 0o700 });
      writeFileSync(join(dir, "apt-get"), "#!/bin/sh\necho local-fixture\n", { mode: 0o700 });
      process.env.PATH = `${dir}:/bin`;
      const result = await new LocalExecutor(dir).runJob(ciJob(["apt-get update"]));
      expect(result.log).not.toContain("sudo");
      expect(result.log).toContain("local-fixture");
      expect(result.exitCode).toBe(0);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "PATH");
      else process.env.PATH = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("process group lifetime", () => {
  it("rejects spawn errors", async () => {
    await expect(
      runProcess("missing-executable-pulse-xyz", [], { cwd: "/tmp", timeoutMs: 2000 }),
    ).rejects.toThrow(/ENOENT/);
  });
  it("keeps streams separate", async () => {
    const r = await runProcess("sh", ["-c", "echo data;echo warning >&2"], {
      cwd: "/tmp",
      timeoutMs: 2000,
    });
    expect(r.stdout).toBe("data\n");
    expect(r.stderr).toBe("warning\n");
  });
  it("preserves an output callback failure through termination", async () => {
    await expect(
      runProcess("sh", ["-c", "echo data;sleep 10"], {
        cwd: "/tmp",
        timeoutMs: 2000,
        onStdout() {
          throw new Error("invalid output");
        },
      }),
    ).rejects.toThrow("invalid output");
  });
  it("fails closed on oversized output", async () => {
    await expect(
      runProcess("head", ["-c", "8500000", "/dev/zero"], { cwd: "/tmp", timeoutMs: 2000 }),
    ).rejects.toThrow("exceeded");
  });
  it("keeps multiline failures visible", async () => {
    const result = await new LocalExecutor("/tmp").runJob(ciJob(["false\necho wrong"]));
    expect(result.exitCode).toBe(1);
  });
  it.each(["abort", "normal", "timeout"])("stops background descendants on %s", async (mode) => {
    const controller = new AbortController();
    const args = mode === "normal" ? "sleep 30 & echo $!" : "sleep 30 & echo $!; wait";
    const result = await runProcess("sh", ["-c", args], {
      cwd: "/tmp",
      timeoutMs: mode === "timeout" ? 500 : 2000,
      signal: controller.signal,
      onStdout() {
        if (mode === "abort") controller.abort();
      },
    });
    expect(result.timedOut).toBe(mode === "timeout");
    expect(result.cancelled).toBe(mode === "abort");
    const pid = Number(result.stdout.trim());
    expect(pid).toBeGreaterThan(1);
    // Reaping an orphan by init can lag close.
    const deadline = performance.now() + 1000;
    for (;;) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        expect((error as NodeJS.ErrnoException).code).toBe("ESRCH");
        break;
      }
      if (performance.now() >= deadline) throw new Error("background process leaked");
      await new Promise((r) => setTimeout(r, 10));
    }
  });
});
it("fails a masked pipeline and redacts credential assignments", async () => {
  const result = await new LocalExecutor("/tmp").runJob(
    ciJob(["echo PASSWORD=fixture-value; false | true"]),
  );
  expect(result.exitCode).toBe(1);
  expect(result.log).not.toContain("fixture-value");
  expect(result.log).toContain("[redacted]");
});
