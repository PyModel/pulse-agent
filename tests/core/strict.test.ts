import { describe, expect, it } from "vitest";
import { LocalExecutor } from "../../src/core/executor.js";
import { RunReport } from "../../src/core/models.js";
import { Runner } from "../../src/core/runner.js";
import { parseEvent } from "../../src/drivers/claude-code.js";
import { StubDriver, StubExecutor, execResult, job } from "../helpers.js";

describe("strict evidence", () => {
  it("invalidates previous successes when a fix regresses a passing job", async () => {
    const exec = new StubExecutor();
    exec.results.set("lint", [execResult(), execResult({ exitCode: 1 })]);
    exec.results.set("test", [execResult({ exitCode: 1 }), execResult()]);
    const report = await new Runner("/tmp", new StubDriver(), { maxAttempts: 2 }, exec).run([
      job("lint"),
      job("test"),
    ]);
    expect(report.overallStatus).toBe("failed");
    expect(report.jobs[0]?.status).toBe("escalated");
  });
  it("rejects ambiguous names before execution", async () => {
    const exec = new StubExecutor();
    await expect(
      new Runner("/tmp", new StubDriver(), {}, exec).run([job("lint"), job("lint")]),
    ).rejects.toThrow(/duplicate/i);
    expect(exec.calls.size).toBe(0);
  });
  it("does not treat zero checks as green", () => expect(new RunReport().exitCode()).toBe(1));
  it("does not trust a cancelled or timed-out executor returning zero", async () => {
    const exec = new StubExecutor();
    exec.results.set("lint", [execResult({ timedOut: true })]);
    const drv = new StubDriver();
    const report = await new Runner("/tmp", drv, {}, exec).run([job("lint")]);
    expect(report.exitCode()).toBe(1);
    expect(drv.calls).toHaveLength(0);
  });
  it("rejects invalid timeout configuration", () =>
    expect(() => new LocalExecutor("/tmp", Number.NaN)).toThrow());
  it("rejects invalid retry configuration", () =>
    expect(
      () => new Runner("/tmp", new StubDriver(), { maxAttempts: Number.POSITIVE_INFINITY }),
    ).toThrow());
  it("drains siblings after an executor rejects", async () => {
    let stopped = false;
    const driver = new StubDriver();
    const r = new Runner(
      "/tmp",
      driver,
      {},
      {
        async runJob(j, signal) {
          if (j.name === "broken") throw new Error("executor failure");
          await new Promise<void>((resolve) => {
            if (signal?.aborted) resolve();
            else signal?.addEventListener("abort", () => resolve());
          });
          stopped = true;
          return execResult({ cancelled: true });
        },
      },
    );
    await expect(r.run([job("broken"), job("sibling")])).rejects.toThrow("executor failure");
    expect(stopped).toBe(true);
  });
  it("releases callbacks even when a driver rejects", async () => {
    const exec = new StubExecutor();
    exec.results.set("lint", [execResult({ exitCode: 1 })]);
    const driver = new StubDriver();
    driver.fix = async () => {
      throw new Error("failed to fix");
    };
    await expect(new Runner("/tmp", driver, {}, exec).run([job("lint")])).rejects.toThrow(
      "failed to fix",
    );
    expect(driver.onOutput).toBeNull();
  });
  it("does not crash on malformed event shapes", () => {
    for (const line of [
      "null",
      '{"type":"assistant","message":{"content":1}}',
      '{"type":"result","result":42}',
    ])
      expect(parseEvent(line)).toEqual([]);
  });
});
