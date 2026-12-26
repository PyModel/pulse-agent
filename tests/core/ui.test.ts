// SPDX-License-Identifier: MIT
// Unit and regression test suite for pure Node.js plain-text runner (plain-runner.ts).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type CIJob, RunReport } from "../../src/core/models.js";
import {
  createPlainCallback,
  formatPlainErrorTail,
  formatPlainRunSummary,
  runPlainTextLoop,
  sanitizePlainText,
} from "../../src/core/ui/plain-runner.js";
import type { AgentDriver } from "../../src/drivers/types.js";

class StubDriver implements AgentDriver {
  name = "stub";
  onOutput: ((log: string) => void) | null = null;
  async fix() {
    return { applied: false, reason: "stub", driverLog: "" };
  }
}

function job(name: string): CIJob {
  return {
    name,
    stage: "test",
    script: ["echo ok"],
    image: null,
    sourceFile: "ci.yml",
    skipReason: null,
  };
}

describe("plain-runner pure Node.js output and watch loop", () => {
  it("strips ANSI/OSC/CSI control sequences, redacts secrets, and bounds error tails", () => {
    const esc = String.fromCharCode(0x1b);
    const lines = Array.from(
      { length: 25 },
      (_, i) => `${esc}[31mline-${i + 1} token=secret_abc_${i}${esc}[0m`,
    );
    const tail = formatPlainErrorTail(lines.join("\n"));
    const tailLines = tail.split("\n");
    expect(tailLines).toHaveLength(15);
    expect(tailLines[0]).toContain("line-11");
    expect(tailLines[14]).toContain("line-25");
    expect(tail).not.toContain(esc);
    expect(tail).not.toContain("secret_abc_");
    expect(tail).toContain("[redacted]");

    const huge = "x".repeat(3_000);
    expect(formatPlainErrorTail(huge).length).toBeLessThanOrEqual(1_500);
    expect(sanitizePlainText(`${esc}]0;title\u0007hello\u0000`)).toBe("hello");

    let captured = "";
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      captured += String(chunk);
      return true;
    });
    const cb = createPlainCallback();
    cb.jobStarted("unit", 1, 2);
    cb.driverStarted("unit", "claude");
    cb.jobFinished("skip-job", {
      name: "skip-job",
      status: "skipped",
      attempts: 0,
      driver: null,
      errorLog: "",
      skipReason: "deploy",
      filesModified: false,
    });
    cb.jobFinished("pass-job", {
      name: "pass-job",
      status: "passed",
      attempts: 1,
      driver: "claude",
      errorLog: "",
      skipReason: null,
      filesModified: true,
    });
    cb.jobFinished("unit", {
      name: "unit",
      status: "escalated",
      attempts: 1,
      driver: null,
      errorLog: `${esc}[31mAssertionError: bad token=ghp_0123456789abcdef012345${esc}[0m\n`,
      skipReason: null,
      filesModified: false,
    });
    writeSpy.mockRestore();

    expect(captured).toContain("FIXED  pass-job");
    expect(captured).toContain("SKIP  skip-job (deploy)");
    expect(captured).toContain("FAIL  unit");
    expect(captured).toContain("AssertionError: bad");
    expect(captured).not.toContain(esc);
    expect(captured).not.toContain("ghp_0123456789abcdef012345");
    expect(captured).toContain("[redacted]");
  });

  it("checks commit_failed before sha and formats delivery status in run summary", () => {
    expect(
      formatPlainRunSummary({
        report: { overallStatus: "passed" },
        sha: "deadbeef1234",
        pushed: false,
        reason: "commit_failed",
      }),
    ).toBe("pulse run: PASSED (commit_failed)");

    expect(
      formatPlainRunSummary({
        report: { overallStatus: "passed" },
        sha: "abcdef123456",
        pushed: true,
        reason: "ok",
      }),
    ).toBe("pulse run: PASSED (commit abcdef12, pushed)");

    expect(
      formatPlainRunSummary({
        report: { overallStatus: "passed" },
        sha: "abcdef123456",
        pushed: false,
        reason: "push_failed",
      }),
    ).toBe("pulse run: PASSED (commit abcdef12, push_failed)");

    expect(
      formatPlainRunSummary({
        report: { overallStatus: "passed" },
        sha: null,
        pushed: false,
        reason: "dirty_pre_run",
      }),
    ).toBe("pulse run: PASSED (dirty_pre_run)");
  });

  it("captures watch baseline AFTER executeAttempt so in-run edits do not self-trigger Run #2", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pulse-plain-watch-"));
    writeFileSync(join(tmp, "app.ts"), "export const v = 1;\n");
    const controller = new AbortController();
    let runs = 0;
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const driver = new StubDriver();
      const jobs = [job("lint")];
      const loopPromise = runPlainTextLoop(tmp, driver, jobs, false, controller.signal, null, {
        agent: "stub",
        maxAttempts: 2,
        failFast: false,
        watch: true,
        debounce: 0,
        selectJobs: async (j) => j,
        parseJobs: async () => jobs,
        executeAttempt: async () => {
          runs++;
          writeFileSync(join(tmp, "generated-during-run.txt"), `run-${runs}\n`);
          return {
            report: new RunReport([
              {
                name: "lint",
                status: "passed",
                attempts: 1,
                driver: null,
                errorLog: "",
                skipReason: null,
                filesModified: true,
              },
            ]),
            sha: null,
            pushed: false,
            reason: "ok",
            exitCode: 0,
          };
        },
      });

      await new Promise((r) => setTimeout(r, 1_300));
      expect(runs).toBe(1);

      controller.abort();
      expect(await loopPromise).toBe(130);
    } finally {
      writeSpy.mockRestore();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
