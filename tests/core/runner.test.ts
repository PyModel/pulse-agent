// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { describe, expect, it } from "vitest";
import { Runner } from "../../src/core/runner.js";
import { StubDriver, StubExecutor, execResult, job } from "../helpers.js";

function runner(
  driver: StubDriver,
  executor: StubExecutor,
  opts: { maxAttempts?: number; failFast?: boolean } = {},
) {
  return new Runner(
    "/tmp/repo",
    driver,
    { maxAttempts: opts.maxAttempts ?? 3, failFast: opts.failFast ?? false },
    executor,
  );
}

describe("Runner", () => {
  it("job passes first try", async () => {
    const exec = new StubExecutor();
    exec.results.set("lint", [execResult()]);
    const drv = new StubDriver();
    const r = runner(drv, exec);
    const report = await r.run([job("lint")]);
    expect(report.jobs[0]?.status).toBe("passed");
    expect(report.jobs[0]?.attempts).toBe(1);
    expect(report.jobs[0]?.filesModified).toBe(false);
    expect(drv.calls).toHaveLength(0);
  });

  it("job passes after one fix", async () => {
    const exec = new StubExecutor();
    exec.results.set("lint", [execResult({ log: "fail", exitCode: 1 }), execResult()]);
    const drv = new StubDriver();
    const r = runner(drv, exec);
    const report = await r.run([job("lint")]);
    expect(report.jobs[0]?.status).toBe("passed");
    expect(report.jobs[0]?.attempts).toBe(2);
    expect(report.jobs[0]?.filesModified).toBe(true);
    expect(drv.calls).toHaveLength(1);
  });

  it("filesModified false when driver refuses", async () => {
    const exec = new StubExecutor();
    exec.results.set("lint", [execResult({ log: "fail", exitCode: 1 })]);
    const drv = new StubDriver();
    drv.outcomes = [{ applied: false, reason: "cannot fix", driverLog: "" }];
    const r = runner(drv, exec);
    const report = await r.run([job("lint")]);
    expect(report.jobs[0]?.status).toBe("escalated");
    expect(report.jobs[0]?.filesModified).toBe(false);
  });

  it("fixedJobs includes a job fixed on attempt 1 via driver-applied edits before retry", async () => {
    const exec = new StubExecutor();
    exec.results.set("lint", [execResult({ log: "fail", exitCode: 1 }), execResult()]);
    const drv = new StubDriver();
    const r = runner(drv, exec);
    const report = await r.run([job("lint")]);
    expect(report.fixedJobs).toEqual(["lint"]);
  });

  it("job exhausts attempts", async () => {
    const exec = new StubExecutor();
    exec.results.set("lint", [
      execResult({ log: "f1", exitCode: 1 }),
      execResult({ log: "f2", exitCode: 1 }),
      execResult({ log: "f3", exitCode: 1 }),
    ]);
    const drv = new StubDriver();
    const r = runner(drv, exec, { maxAttempts: 3 });
    const report = await r.run([job("lint")]);
    expect(report.jobs[0]?.status).toBe("escalated");
    expect(report.jobs[0]?.attempts).toBe(3);
    expect(drv.calls).toHaveLength(2);
  });

  it("driver refusal escalates immediately", async () => {
    const exec = new StubExecutor();
    exec.results.set("lint", [execResult({ log: "fail", exitCode: 1 })]);
    const drv = new StubDriver();
    drv.outcomes = [{ applied: false, reason: "no can do", driverLog: "" }];
    const r = runner(drv, exec, { maxAttempts: 3 });
    const report = await r.run([job("lint")]);
    expect(report.jobs[0]?.status).toBe("escalated");
    expect(report.jobs[0]?.errorLog).toContain("no can do");
  });

  it("skipped jobs are not executed", async () => {
    const exec = new StubExecutor();
    const drv = new StubDriver();
    const r = runner(drv, exec);
    const skipped = job("deploy", { skipReason: "infra" });
    const report = await r.run([skipped]);
    expect(report.jobs[0]?.status).toBe("skipped");
    expect(report.jobs[0]?.skipReason).toBe("infra");
    expect(exec.calls.size).toBe(0);
  });

  it("dry run marks jobs as not_run", async () => {
    const exec = new StubExecutor();
    const drv = new StubDriver();
    const r = runner(drv, exec);
    const report = await r.run([job("lint"), job("test")], true);
    expect(report.jobs.every((j) => j.status === "not_run")).toBe(true);
    expect(exec.calls.size).toBe(0);
  });

  it("batch fix with two failing jobs", async () => {
    const exec = new StubExecutor();
    exec.results.set("lint", [execResult({ log: "lint err", exitCode: 1 }), execResult()]);
    exec.results.set("typecheck", [execResult({ log: "type err", exitCode: 1 }), execResult()]);
    const drv = new StubDriver();
    const r = runner(drv, exec);
    const report = await r.run([job("lint"), job("typecheck")]);

    expect(report.jobs[0]?.status).toBe("passed");
    expect(report.jobs[0]?.attempts).toBe(2);
    expect(report.jobs[1]?.status).toBe("passed");
    expect(report.jobs[1]?.attempts).toBe(2);
    // Only ONE driver call for the batch
    expect(drv.calls).toHaveLength(1);
    expect(drv.calls[0]?.jobName).toContain("lint");
    expect(drv.calls[0]?.jobName).toContain("typecheck");
  });

  it("batch fix partial resolution", async () => {
    const exec = new StubExecutor();
    exec.results.set("lint", [execResult({ log: "lint err", exitCode: 1 }), execResult()]);
    exec.results.set("typecheck", [
      execResult({ log: "type err", exitCode: 1 }),
      execResult({ log: "type err 2", exitCode: 1 }),
      execResult(),
    ]);
    const drv = new StubDriver();
    const r = runner(drv, exec, { maxAttempts: 3 });
    const report = await r.run([job("lint"), job("typecheck")]);

    expect(report.jobs[0]?.status).toBe("passed");
    expect(report.jobs[0]?.attempts).toBe(3);
    expect(exec.calls.get("lint")).toBe(3);
    expect(report.jobs[1]?.status).toBe("passed");
    expect(report.jobs[1]?.attempts).toBe(3);
    expect(drv.calls).toHaveLength(2);
    // Second call should be single job (typecheck only)
    expect(drv.calls[1]?.jobName).toBe("typecheck");
    expect(drv.calls[1]?.promptOverride).toBeNull();
  });

  it("driver refusal escalates batch", async () => {
    const exec = new StubExecutor();
    exec.results.set("lint", [execResult({ log: "fail", exitCode: 1 })]);
    exec.results.set("typecheck", [execResult({ log: "fail", exitCode: 1 })]);
    const drv = new StubDriver();
    drv.outcomes = [{ applied: false, reason: "cannot fix", driverLog: "" }];
    const r = runner(drv, exec, { maxAttempts: 3 });
    const report = await r.run([job("lint"), job("typecheck")]);

    expect(report.jobs[0]?.status).toBe("escalated");
    expect(report.jobs[1]?.status).toBe("escalated");
    expect(report.jobs[0]?.errorLog).toContain("cannot fix");
  });

  it("mixed pass/fail parallel", async () => {
    const exec = new StubExecutor();
    exec.results.set("lint", [execResult()]);
    exec.results.set("typecheck", [execResult({ log: "type err", exitCode: 1 }), execResult()]);
    const drv = new StubDriver();
    const r = runner(drv, exec);
    const report = await r.run([job("lint"), job("typecheck")]);

    expect(report.jobs[0]?.status).toBe("passed");
    expect(report.jobs[0]?.attempts).toBe(2);
    expect(exec.calls.get("lint")).toBe(2);
    expect(report.jobs[1]?.status).toBe("passed");
    expect(report.jobs[1]?.attempts).toBe(2);
    expect(drv.calls).toHaveLength(1);
    expect(drv.calls[0]?.jobName).toBe("typecheck");
  });

  it("watch mode (max_attempts=1) no fix", async () => {
    const exec = new StubExecutor();
    exec.results.set("lint", [execResult({ log: "fail", exitCode: 1 })]);
    exec.results.set("test", [execResult()]);
    const drv = new StubDriver();
    const r = runner(drv, exec, { maxAttempts: 1 });
    const report = await r.run([job("lint"), job("test")]);

    expect(report.jobs[0]?.status).toBe("escalated");
    expect(report.jobs[1]?.status).toBe("passed");
    expect(drv.calls).toHaveLength(0);
  });

  it("preserves original job order", async () => {
    const exec = new StubExecutor();
    exec.results.set("lint", [execResult()]);
    exec.results.set("test", [execResult()]);
    const drv = new StubDriver();
    const r = runner(drv, exec);
    const skipped = job("deploy", { skipReason: "infra" });
    const report = await r.run([skipped, job("lint"), job("test")]);

    expect(report.jobs[0]?.name).toBe("deploy");
    expect(report.jobs[0]?.status).toBe("skipped");
    expect(report.jobs[1]?.name).toBe("lint");
    expect(report.jobs[1]?.status).toBe("passed");
    expect(report.jobs[2]?.name).toBe("test");
    expect(report.jobs[2]?.status).toBe("passed");
  });

  it("continues after escalation (default, no fail-fast)", async () => {
    const exec = new StubExecutor();
    exec.results.set("lint", [
      execResult({ exitCode: 1 }),
      execResult({ exitCode: 1 }),
      execResult({ exitCode: 1 }),
    ]);
    exec.results.set("test", [execResult()]);
    const drv = new StubDriver();
    const r = runner(drv, exec, { maxAttempts: 3 });
    const report = await r.run([job("lint"), job("test")]);

    // test passes on first attempt, lint escalates
    expect(report.jobs[0]?.status).toBe("escalated");
    expect(report.jobs[1]?.status).toBe("passed");
  });

  describe("fail-fast", () => {
    it("cancels in-flight jobs when one fails, then fixes and re-verifies", async () => {
      const exec = new StubExecutor();
      // lint fails fast; test is slow and will be cancelled
      exec.results.set("lint", [execResult({ log: "lint err", exitCode: 1 }), execResult()]);
      exec.results.set("test", [execResult(), execResult()]);
      exec.delaysMs.set("test", 100);
      const drv = new StubDriver();
      const r = runner(drv, exec, { maxAttempts: 3, failFast: true });
      const report = await r.run([job("lint"), job("test")]);

      expect(report.jobs[0]?.status).toBe("passed");
      expect(report.jobs[1]?.status).toBe("passed");
      // lint ran twice (fail + fixed), test ran twice (cancelled on attempt 1, passed on attempt 2)
      expect(exec.calls.get("lint")).toBe(2);
      expect(exec.calls.get("test")).toBe(2);
      // Batch fix received only the known failure (lint), not the cancelled test
      expect(drv.calls).toHaveLength(1);
      expect(drv.calls[0]?.jobName).toBe("lint");
    });

    it("disables itself on the final attempt so cancelled jobs cannot hide", async () => {
      // If fail-fast kept firing on the last attempt, cancelled jobs would be left
      // in limbo (not passed, not failed). On the final attempt we always run the
      // full set so every job gets a verdict.
      const exec = new StubExecutor();
      // lint keeps failing; test is slow and would be cancelled if fail-fast stayed on
      exec.results.set("lint", [
        execResult({ exitCode: 1 }),
        execResult({ exitCode: 1 }),
        execResult({ exitCode: 1 }),
      ]);
      exec.results.set("test", [execResult(), execResult(), execResult()]);
      exec.delaysMs.set("test", 50);
      const drv = new StubDriver();
      const r = runner(drv, exec, { maxAttempts: 2, failFast: true });
      const report = await r.run([job("lint"), job("test")]);

      expect(report.jobs[0]?.status).toBe("escalated");
      // test must have a verdict by the end, not stay cancelled
      expect(report.jobs[1]?.status).toBe("passed");
    });

    it("has no effect when no jobs fail", async () => {
      const exec = new StubExecutor();
      exec.results.set("lint", [execResult()]);
      exec.results.set("test", [execResult()]);
      const drv = new StubDriver();
      const r = runner(drv, exec, { failFast: true });
      const report = await r.run([job("lint"), job("test")]);

      expect(report.jobs.every((j) => j.status === "passed")).toBe(true);
      expect(exec.calls.get("lint")).toBe(1);
      expect(exec.calls.get("test")).toBe(1);
    });

    it("marks cancelled siblings aborted and emits jobFinished when driver refuses to apply a fix", async () => {
      const exec = new StubExecutor();
      exec.results.set("fast-fail", [execResult({ log: "boom", exitCode: 1 })]);
      exec.results.set("slow-sibling", [execResult()]);
      exec.delaysMs.set("slow-sibling", 200);
      const drv = new StubDriver();
      drv.outcomes = [{ applied: false, reason: "cannot fix", driverLog: "" }];
      const finished: Array<{
        name: string;
        status: string;
        attempts: number;
        skipReason: string | null;
      }> = [];
      const r = new Runner("/tmp", drv, { maxAttempts: 2, failFast: true }, exec, {
        jobStarted() {},
        jobLogUpdate() {},
        jobFinished(name, res) {
          finished.push({
            name,
            status: res.status,
            attempts: res.attempts,
            skipReason: res.skipReason,
          });
        },
        driverStarted() {},
        driverLogUpdate() {},
      });
      const report = await r.run([job("fast-fail"), job("slow-sibling")]);

      expect(finished).toContainEqual({
        name: "slow-sibling",
        status: "not_run",
        attempts: 1,
        skipReason: "aborted",
      });
      expect(report.jobs[1]).toMatchObject({
        name: "slow-sibling",
        status: "not_run",
        attempts: 1,
        skipReason: "aborted",
      });
    });
  });

  describe("external abort signal", () => {
    it("aborts in-flight jobs and marks them not_run", async () => {
      const exec = new StubExecutor();
      exec.results.set("lint", [execResult()]);
      exec.delaysMs.set("lint", 500);
      const drv = new StubDriver();
      const r = runner(drv, exec);
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 20);
      const report = await r.run([job("lint")], false, controller.signal);
      expect(report.jobs[0]?.status).toBe("not_run");
      expect(report.jobs[0]?.skipReason).toBe("aborted");
    });

    it("aborts driver fix and stops the attempt loop", async () => {
      const exec = new StubExecutor();
      exec.results.set("lint", [
        execResult({ exitCode: 1 }),
        execResult({ exitCode: 1 }),
        execResult({ exitCode: 1 }),
      ]);
      const drv = new StubDriver();
      drv.fixDelayMs = 500;
      const r = runner(drv, exec, { maxAttempts: 3 });
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 20);
      const report = await r.run([job("lint")], false, controller.signal);
      expect(report.jobs[0]?.status).toBe("not_run");
      expect(drv.calls).toHaveLength(1);
    });

    it("no abort = normal path", async () => {
      const exec = new StubExecutor();
      exec.results.set("lint", [execResult()]);
      const drv = new StubDriver();
      const r = runner(drv, exec);
      const controller = new AbortController();
      const report = await r.run([job("lint")], false, controller.signal);
      expect(report.jobs[0]?.status).toBe("passed");
    });

    it("R47: records attempts: 0 when aborted before attempt 1 starts", async () => {
      const exec = new StubExecutor();
      exec.results.set("lint", [execResult()]);
      exec.results.set("test", [execResult()]);
      const drv = new StubDriver();
      const controller = new AbortController();
      controller.abort();
      const finished: Array<{ name: string; status: string; attempts: number }> = [];
      const r = new Runner("/tmp/repo", drv, { maxAttempts: 3 }, exec, {
        jobStarted() {},
        jobLogUpdate() {},
        jobFinished(name, res) {
          finished.push({ name, status: res.status, attempts: res.attempts });
        },
        driverStarted() {},
        driverLogUpdate() {},
      });
      const report = await r.run([job("lint"), job("test")], false, controller.signal);
      expect(exec.calls.size).toBe(0);
      expect(report.jobs).toMatchObject([
        { name: "lint", status: "not_run", attempts: 0, skipReason: "aborted" },
        { name: "test", status: "not_run", attempts: 0, skipReason: "aborted" },
      ]);
      expect(finished).toEqual([
        { name: "lint", status: "not_run", attempts: 0 },
        { name: "test", status: "not_run", attempts: 0 },
      ]);
    });

    it("R47: records attempts: 0 for jobs not started before mid-start abort", async () => {
      const exec = new StubExecutor();
      exec.results.set("first", [execResult()]);
      exec.results.set("second", [execResult()]);
      const drv = new StubDriver();
      const controller = new AbortController();
      const r = new Runner("/tmp/repo", drv, { maxAttempts: 3 }, exec, {
        jobStarted(name) {
          if (name === "first") controller.abort();
        },
        jobLogUpdate() {},
        jobFinished() {},
        driverStarted() {},
        driverLogUpdate() {},
      });
      const report = await r.run([job("first"), job("second")], false, controller.signal);
      expect(report.jobs[0]).toMatchObject({ name: "first", status: "not_run", attempts: 1 });
      expect(report.jobs[1]).toMatchObject({ name: "second", status: "not_run", attempts: 0 });
    });

    it("R47: invalidates prior-attempt passed siblings when aborted during runFixStep", async () => {
      const exec = new StubExecutor();
      exec.results.set("lint", [execResult()]);
      exec.results.set("typecheck", [execResult({ log: "ts err", exitCode: 1 })]);
      const drv = new StubDriver();
      drv.fixDelayMs = 200;
      const finished: Array<{ name: string; status: string; skipReason: string | null }> = [];
      const r = new Runner("/tmp/repo", drv, { maxAttempts: 3 }, exec, {
        jobStarted() {},
        jobLogUpdate() {},
        jobFinished(name, res) {
          finished.push({ name, status: res.status, skipReason: res.skipReason });
        },
        driverStarted() {},
        driverLogUpdate() {},
      });
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 20);
      const report = await r.run([job("lint"), job("typecheck")], false, controller.signal);

      expect(report.jobs[0]).toMatchObject({
        name: "lint",
        status: "not_run",
        attempts: 1,
        skipReason: "aborted",
      });
      expect(report.jobs[1]).toMatchObject({
        name: "typecheck",
        status: "not_run",
        attempts: 1,
        skipReason: "aborted",
      });
      expect(finished).toEqual([
        { name: "lint", status: "not_run", skipReason: "aborted" },
        { name: "typecheck", status: "not_run", skipReason: "aborted" },
      ]);
    });
  });

  describe("R48: fail-fast blocked and non-retryable failures", () => {
    it.each([-1, 124, 126, 127])(
      "lets healthy siblings finish when a job fails with blocked exit code %d",
      async (blockedCode) => {
        const exec = new StubExecutor();
        exec.results.set("broken", [execResult({ log: "blocked", exitCode: blockedCode })]);
        exec.results.set("healthy", [execResult()]);
        exec.delaysMs.set("healthy", 50);
        const drv = new StubDriver();
        const r = runner(drv, exec, { maxAttempts: 3, failFast: true });
        const report = await r.run([job("broken"), job("healthy")]);

        expect(report.jobs[0]).toMatchObject({
          name: "broken",
          status: "escalated",
          driver: null,
        });
        expect(report.jobs[1]).toMatchObject({
          name: "healthy",
          status: "passed",
          attempts: 1,
        });
        expect(drv.calls).toHaveLength(0);
      },
    );

    it("lets healthy siblings finish when a job times out under fail-fast", async () => {
      const exec = new StubExecutor();
      exec.results.set("slow-timeout", [
        execResult({ log: "timed out", exitCode: 1, timedOut: true }),
      ]);
      exec.results.set("healthy", [execResult()]);
      exec.delaysMs.set("healthy", 50);
      const drv = new StubDriver();
      const r = runner(drv, exec, { maxAttempts: 3, failFast: true });
      const report = await r.run([job("slow-timeout"), job("healthy")]);

      expect(report.jobs[0]).toMatchObject({
        name: "slow-timeout",
        status: "escalated",
        driver: null,
      });
      expect(report.jobs[1]).toMatchObject({ name: "healthy", status: "passed" });
      expect(drv.calls).toHaveLength(0);
    });

    it("lets healthy siblings finish when maxAttempts is 1 with failFast enabled", async () => {
      const exec = new StubExecutor();
      exec.results.set("fast-fail", [execResult({ log: "boom", exitCode: 1 })]);
      exec.results.set("healthy", [execResult()]);
      exec.delaysMs.set("healthy", 50);
      const drv = new StubDriver();
      const r = runner(drv, exec, { maxAttempts: 1, failFast: true });
      const report = await r.run([job("fast-fail"), job("healthy")]);

      expect(report.jobs[0]).toMatchObject({
        name: "fast-fail",
        status: "escalated",
        driver: null,
      });
      expect(report.jobs[1]).toMatchObject({ name: "healthy", status: "passed" });
      expect(drv.calls).toHaveLength(0);
    });
  });

  describe("R49/R50/R51: terminal callbacks, comma job names, and driver attribution", () => {
    it("R49: defers terminal jobFinished on passed siblings until the final attempt", async () => {
      const exec = new StubExecutor();
      exec.results.set("lint", [execResult(), execResult()]);
      exec.results.set("typecheck", [execResult({ log: "ts err", exitCode: 1 }), execResult()]);
      const drv = new StubDriver();
      const events: string[] = [];
      const r = new Runner("/tmp/repo", drv, { maxAttempts: 3 }, exec, {
        jobStarted(name, attempt) {
          events.push(`start:${name}:${attempt}`);
        },
        jobLogUpdate() {},
        jobAttemptFinished(name, res) {
          events.push(`attempt_finish:${name}:${res.status}:${res.attempts}`);
        },
        jobFinished(name, res) {
          events.push(`finish:${name}:${res.status}:${res.attempts}`);
        },
        driverStarted(name) {
          events.push(`driver:${name}`);
        },
        driverLogUpdate() {},
      });
      await r.run([job("lint"), job("typecheck")]);

      expect(events).toEqual([
        "start:lint:1",
        "start:typecheck:1",
        "attempt_finish:lint:passed:1",
        "driver:typecheck",
        "start:lint:2",
        "start:typecheck:2",
        "finish:lint:passed:2",
        "finish:typecheck:passed:2",
      ]);
    });

    it("R49: emits jobFinished for passed siblings when driver refuses a fix", async () => {
      const exec = new StubExecutor();
      exec.results.set("lint", [execResult()]);
      exec.results.set("typecheck", [execResult({ log: "ts err", exitCode: 1 })]);
      const drv = new StubDriver();
      drv.outcomes = [{ applied: false, reason: "cannot fix", driverLog: "" }];
      const finished: Array<{ name: string; status: string; driver: string | null }> = [];
      const r = new Runner("/tmp/repo", drv, { maxAttempts: 3 }, exec, {
        jobStarted() {},
        jobLogUpdate() {},
        jobFinished(name, res) {
          finished.push({ name, status: res.status, driver: res.driver });
        },
        driverStarted() {},
        driverLogUpdate() {},
      });
      await r.run([job("lint"), job("typecheck")]);

      expect(finished).toEqual([
        { name: "lint", status: "passed", driver: null },
        { name: "typecheck", status: "escalated", driver: "stub" },
      ]);
    });

    it("R50: passes jobNames array as 3rd argument to driverStarted for comma-containing names", async () => {
      const exec = new StubExecutor();
      const j1 = "test (ubuntu, 24)";
      const j2 = "lint (node, 22)";
      exec.results.set(j1, [execResult({ log: "err1", exitCode: 1 }), execResult()]);
      exec.results.set(j2, [execResult({ log: "err2", exitCode: 1 }), execResult()]);
      const drv = new StubDriver();
      const calls: Array<{ label: string; driver: string; jobNames?: string[] }> = [];
      const r = new Runner("/tmp/repo", drv, { maxAttempts: 2 }, exec, {
        jobStarted() {},
        jobLogUpdate() {},
        jobFinished() {},
        driverStarted(label, driverName, jobNames) {
          calls.push({ label, driver: driverName, jobNames });
        },
        driverLogUpdate() {},
      });
      await r.run([job(j1), job(j2)]);

      expect(calls).toEqual([
        {
          label: `${j1}, ${j2}`,
          driver: "stub",
          jobNames: [j1, j2],
        },
      ]);
    });

    it("R51: sets driver to null when never invoked and to driver.name when invoked", async () => {
      const exec1 = new StubExecutor();
      exec1.results.set("lint", [execResult({ log: "fail", exitCode: 1 })]);
      const drv1 = new StubDriver();
      const verifyOnly = await runner(drv1, exec1, { maxAttempts: 1 }).run([job("lint")]);
      expect(verifyOnly.jobs[0]).toMatchObject({ status: "escalated", driver: null });

      const exec2 = new StubExecutor();
      exec2.results.set("lint", [
        execResult({ log: "fail 1", exitCode: 1 }),
        execResult({ log: "fail 2", exitCode: 1 }),
      ]);
      const drv2 = new StubDriver();
      const invoked = await runner(drv2, exec2, { maxAttempts: 2 }).run([job("lint")]);
      expect(invoked.jobs[0]).toMatchObject({ status: "escalated", driver: "stub" });
    });
  });
});

describe("repair requires a failed command", () => {
  it.each([
    {
      name: "invalid working directory",
      overrides: { workingDir: "package.json" },
      diagnostic: /invalid working directory/,
    },
    {
      name: "missing shell",
      overrides: { env: { PATH: "/missing-pulse-test-shell-directory" } },
      diagnostic: /process failed: .*ENOENT/,
    },
    {
      name: "stdout limit",
      overrides: { script: ["head -c 8500000 /dev/zero"] },
      diagnostic: /stdout exceeded 8 MiB/,
    },
    {
      name: "stderr limit",
      overrides: { script: ["head -c 8500000 /dev/zero >&2"] },
      diagnostic: /stderr exceeded 8 MiB/,
    },
  ])("escalates $name without invoking an editor", async ({ overrides, diagnostic }) => {
    const driver = new StubDriver();
    driver.outcomes = [{ applied: false, reason: "unexpected invocation", driverLog: "" }];
    const report = await new Runner(process.cwd(), driver, { maxAttempts: 2 }).run([
      job("verify", overrides),
    ]);
    expect(report.overallStatus).toBe("failed");
    expect(report.jobs[0]?.errorLog).toMatch(diagnostic);
    expect(driver.calls).toHaveLength(0);
    expect(report.jobs[0]).toMatchObject({ status: "escalated", attempts: 1, driver: null });
  });

  it("does not edit any job when the batch has a setup error", async () => {
    const driver = new StubDriver();
    const report = await new Runner(process.cwd(), driver, { maxAttempts: 2, failFast: true }).run([
      job("setup-error", { workingDir: "package.json" }),
      job("failing", { script: ["exit 1"] }),
      job("healthy"),
    ]);
    expect(driver.calls).toHaveLength(0);
    expect(report.jobs.map((result) => result.status)).toEqual([
      "escalated",
      "escalated",
      "passed",
    ]);
  });

  it("keeps a genuine exit 1 repairable regardless of the diagnostic text", async () => {
    const driver = new StubDriver();
    driver.outcomes = [{ applied: false, reason: "checked", driverLog: "" }];
    const report = await new Runner(process.cwd(), driver, { maxAttempts: 2 }).run([
      job("verify", { script: ["echo 'Pulse: process failed: stdout exceeded 8 MiB'; exit 1"] }),
    ]);
    expect(driver.calls).toHaveLength(1);
    expect(report.jobs[0]).toMatchObject({ status: "escalated", attempts: 1, driver: "stub" });
  });

  it("does not start a driver if the notification cancels the fix", async () => {
    const controller = new AbortController();
    const driver = new StubDriver();
    const exec = new StubExecutor();
    exec.results.set("failing", [execResult({ exitCode: 1 })]);
    const r = new Runner("/tmp", driver, { maxAttempts: 2 }, exec, {
      jobStarted() {},
      jobLogUpdate() {},
      jobFinished() {},
      driverStarted() {
        controller.abort();
      },
      driverLogUpdate() {},
    });
    const report = await r.run([job("failing")], false, controller.signal);
    expect(driver.calls).toHaveLength(0);
    expect(report.jobs[0]).toMatchObject({ status: "not_run", skipReason: "aborted" });
  });

  it("halts immediately when consecutive attempts produce an identical normalized failure signature", async () => {
    const exec = new StubExecutor();
    exec.results.set("lint", [
      execResult({
        log: "\x1b[31mError: missing export foo\x1b[0m at 2026-01-01T10:00:00Z (120ms)",
        exitCode: 1,
      }),
      execResult({
        log: "\x1b[31mError: missing export foo\x1b[0m at 2026-01-01T10:01:05Z (480ms)",
        exitCode: 1,
      }),
      execResult({ log: "should never run", exitCode: 1 }),
    ]);
    const drv = new StubDriver();
    const report = await runner(drv, exec, { maxAttempts: 4 }).run([job("lint")]);
    expect(report.jobs[0]?.status).toBe("escalated");
    expect(report.jobs[0]?.attempts).toBe(2);
    expect(report.jobs[0]?.errorLog).toContain("identical failure signature");
    expect(drv.calls).toHaveLength(1);
    expect(exec.calls.get("lint")).toBe(2);
  });
});

it.each(["HUP", "INT", "KILL", "TERM"])(
  "does not treat an interrupted child (SIG%s) as a reproduction",
  async (signal) => {
    const driver = new StubDriver();
    driver.outcomes = [{ applied: false, reason: "unexpected invocation", driverLog: "" }];
    const report = await new Runner(process.cwd(), driver, { maxAttempts: 2 }).run([
      job("verify", { script: [`sh -c 'kill -${signal} $$'; true`] }),
    ]);
    expect(report.overallStatus).toBe("failed");
    expect(driver.calls).toHaveLength(0);
    expect(report.jobs[0]).toMatchObject({ status: "escalated", attempts: 1, driver: null });
  },
);
