import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { describe, expect, it, vi } from "vitest";
import { parseCIConfig } from "../../src/core/ci-parser.js";
import { LocalExecutor, runProcess } from "../../src/core/executor.js";
import type { CIJob } from "../../src/core/models.js";

function ciJob(script: string[], overrides: Partial<CIJob> = {}): CIJob {
  return {
    name: "test",
    stage: "test",
    script,
    image: null,
    sourceFile: "",
    skipReason: null,
    ...overrides,
  };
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
  it("round-trips arbitrary bytes through stdin and stdout as latin1", async () => {
    const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const options = {
      cwd: "/tmp",
      timeoutMs: 2000,
      encoding: "latin1",
      maxOutputBytes: 256,
    } as const;
    const r = await runProcess("cat", [], { ...options, stdin: bytes.toString("latin1") });
    expect(Buffer.from(r.stdout, "latin1")).toEqual(bytes);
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

describe("hardening regressions (R26, R27, R28, R29, EN1, EN10)", () => {
  it("resolves cleanly after short drain grace when setsid grandchild holds stdout open (R26)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pulse-setsid-"));
    const pidFile = join(dir, "grandchild.pid");
    let grandchildPid: number | null = null;
    try {
      const t0 = performance.now();
      const result = await runProcess(
        "node",
        [
          "-e",
          `const { spawn } = require("node:child_process");
           const { writeFileSync } = require("node:fs");
           const c = spawn("sleep", ["10"], { detached: true, stdio: ["ignore", 1, 2] });
           writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
           c.unref();
           process.stdout.write("parent-done\\n");`,
        ],
        { cwd: dir, timeoutMs: 5000 },
      );
      const elapsed = performance.now() - t0;
      grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(result.exitCode).toBe(0);
      expect(result.timedOut).toBe(false);
      expect(result.stdout).toContain("parent-done");
      expect(elapsed).toBeLessThan(2000);
    } finally {
      if (grandchildPid && grandchildPid > 1) {
        try {
          process.kill(grandchildPid, "SIGKILL");
        } catch {
          // already exited
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports custom maxOutputBytes and catches output floods as failed ExecResult in LocalExecutor (R28, R29)", async () => {
    await expect(
      runProcess("node", ["-e", 'process.stdout.write("x".repeat(200))'], {
        cwd: "/tmp",
        timeoutMs: 2000,
        maxOutputBytes: 100,
      }),
    ).rejects.toThrow(/stdout exceeded 100 bytes/);

    const ok = await runProcess("node", ["-e", 'process.stdout.write("x".repeat(200))'], {
      cwd: "/tmp",
      timeoutMs: 2000,
      maxOutputBytes: 512,
    });
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout.length).toBe(200);

    // LocalExecutor converts oversized output into a structured failed ExecResult instead of rejecting
    const exec = new LocalExecutor("/tmp", 10);
    const flood = await exec.runJob(ciJob(["head -c 8500000 /dev/zero"]));
    expect(flood.exitCode).toBe(1);
    expect(flood.timedOut).toBe(false);
    expect(flood.log).toContain("stdout exceeded 8 MiB");
    expect(Buffer.byteLength(flood.log, "utf8")).toBeLessThanOrEqual(1024 * 1024);
  });

  it("supports single-shell mode, default CI env, job.env overrides, workingDir containment, and onLog streaming (R27, EN1, EN10)", async () => {
    const base = mkdtempSync(join(tmpdir(), "pulse-exec-"));
    const repo = join(base, "repo");
    const sub = join(repo, "sub");
    const outside = join(base, "outside");
    mkdirSync(sub, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(repo, "escape"));
    try {
      const exec = new LocalExecutor(repo, 30);

      // Default CI=true and GIT_TERMINAL_PROMPT=0 + job.env override
      const envRes = await exec.runJob(
        ciJob(["echo CI=$CI PROMPT=$GIT_TERMINAL_PROMPT CUSTOM=$MY_FLAG"], {
          env: { MY_FLAG: "yes" },
        }),
      );
      expect(envRes.exitCode).toBe(0);
      expect(envRes.log).toContain("CI=true PROMPT=0 CUSTOM=yes");

      // single-shell preserves cd and export across script commands
      const single = await exec.runJob(
        ciJob(["export SHARED_VAR=kept", "cd sub", "pwd && echo $SHARED_VAR"], {
          shellMode: "single-shell",
        }),
      );
      expect(single.exitCode).toBe(0);
      expect(single.log).toContain("sub");
      expect(single.log).toContain("kept");

      // per-step isolates export across commands
      const isolated = await exec.runJob(
        ciJob(["export STEP_ONLY=secret", "echo val=${STEP_ONLY:-missing}"], {
          shellMode: "per-step",
        }),
      );
      expect(isolated.exitCode).toBe(0);
      expect(isolated.log).toContain("val=missing");

      // Safe workingDir works; escaping workingDir fails closed without running script
      const goodDir = await exec.runJob(ciJob(["pwd"], { workingDir: "sub" }));
      expect(goodDir.exitCode).toBe(0);
      expect(goodDir.log).toContain("sub");

      const badDir = await exec.runJob(
        ciJob(["echo SHOULD_NOT_RUN"], { workingDir: "../outside" }),
      );
      expect(badDir.exitCode).toBe(1);
      expect(badDir.log).not.toContain("SHOULD_NOT_RUN");

      const badLink = await exec.runJob(ciJob(["echo SHOULD_NOT_RUN"], { workingDir: "escape" }));
      expect(badLink.exitCode).toBe(1);
      expect(badLink.log).not.toContain("SHOULD_NOT_RUN");

      // Incremental onLog streaming delivers redacted chunks
      const streamed: string[] = [];
      const streamRes = await exec.runJob(
        ciJob(["echo TOKEN=supersecret123; echo err-line >&2"]),
        undefined,
        { onLog: (chunk) => streamed.push(chunk) },
      );
      expect(streamRes.exitCode).toBe(0);
      const joined = streamed.join("");
      expect(joined).toContain("[redacted]");
      expect(joined).not.toContain("supersecret123");
      expect(joined).toContain("err-line");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("job deadline", () => {
  it.each(["before spawn", "before exit"])(
    "enforces time spent in a log callback %s",
    async (phase) => {
      let now = 0;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
      try {
        const result = await new LocalExecutor("/tmp", 1).runJob(
          ciJob(["echo event; exit 1"]),
          undefined,
          {
            onLog(chunk) {
              if (phase === "before spawn" || chunk === "event\n") now = 2000;
            },
          },
        );
        expect(result).toMatchObject({ timedOut: true, exitCode: 124, cancelled: false });
        if (phase === "before spawn") expect(result.log).not.toContain("\nevent\n");
      } finally {
        clock.mockRestore();
      }
    },
  );
});

it("verifies the selected checkout even inside a Git hook with its own worktree and index", async () => {
  const variables = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  ];
  try {
    for (const key of variables) vi.stubEnv(key, "/missing-pulse-other-worktree");
    vi.stubEnv("GIT_TERMINAL_PROMPT", "1");
    const result = await new LocalExecutor(process.cwd()).runJob(
      ciJob(
        [
          'test "$GIT_TERMINAL_PROMPT" = 0',
          'test "$(git rev-parse --is-inside-work-tree)" = true',
          ...variables.map((key) => `test -z "$${key}"`),
        ],
        { shellMode: "single-shell" },
      ),
    );
    expect(result.exitCode).toBe(0);
    expect(process.env.GIT_DIR).toBe("/missing-pulse-other-worktree");
  } finally {
    vi.unstubAllEnvs();
  }
});

it("keeps the exact UTF-8 log tail through multiple buffer compactions", async () => {
  const result = await new LocalExecutor("/tmp").runJob(
    ciJob([`node -e 'process.stdout.write("✓".repeat(1100000) + "end")'`]),
  );
  expect(result.exitCode).toBe(0);
  expect(Buffer.byteLength(result.log)).toBe(1_048_575);
  expect(result.log).toMatch(/^✓+end$/);
});

it("caps the returned log after redaction expands a diagnostic", async () => {
  const result = await new LocalExecutor("/tmp").runJob(
    ciJob([`node -e 'process.stdout.write("X".repeat(1048576) + "\\nTOKEN=x\\n")'`]),
  );
  expect(result.exitCode).toBe(0);
  expect(result.log.endsWith("TOKEN=[redacted]\n")).toBe(true);
  expect(Buffer.byteLength(result.log)).toBeLessThanOrEqual(1024 * 1024);
});

describe("timeout bounds (S6)", () => {
  it("caps job.timeoutSeconds to LocalExecutor.timeoutSeconds instead of extending it", async () => {
    const exec = new LocalExecutor("/tmp", 1);
    const result = await exec.runJob(
      ciJob(['sleep 1.5 && printf "%s%s\\n" RAN_ PAST_CAP'], { timeoutSeconds: 60 }),
    );
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(124);
    expect(result.log).not.toContain("RAN_PAST_CAP");
    expect(result.log).toContain("timed out after 1s");
  });

  it("reports step timeout duration when a shorter per-step timeout fires", async () => {
    const exec = new LocalExecutor("/tmp", 30);
    const result = await exec.runJob(
      ciJob(["sleep 10"], { timeoutSeconds: 30, stepTimeouts: [1] }),
    );
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(124);
    expect(result.log).toContain("timed out after 1s");
  });

  it("clamps sub-second workflow timeout-minutes to >= 1s and executes cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pulse-subsec-"));
    try {
      mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
      writeFileSync(
        join(dir, ".github", "workflows", "subsec.yml"),
        "on: push\njobs:\n  fast:\n    runs-on: ubuntu-latest\n    timeout-minutes: 0.001\n    steps:\n      - timeout-minutes: 0.001\n        run: echo subsec-ok\n",
      );
      const fast = parseCIConfig(dir, "github").find((j) => j.name === "fast");
      expect(fast?.skipReason).toBeNull();
      expect(fast?.timeoutSeconds).toBe(1);
      expect(fast?.stepTimeouts).toEqual([1]);
      const result = await new LocalExecutor(dir, 30).runJob(fast!);
      expect(result.exitCode).toBe(0);
      expect(result.log).toContain("subsec-ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
