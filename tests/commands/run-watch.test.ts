import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runRunCommand } from "../../src/commands/run.js";
import { RunReport } from "../../src/core/models.js";
import { Runner } from "../../src/core/runner.js";
const mock = vi.hoisted(() => ({
  start: vi.fn(),
  stop: vi.fn(),
  initJobs: vi.fn(),
  setOnAbort: vi.fn(),
  setNotice: vi.fn(),
  setLoading: vi.fn(),
  markDone: vi.fn(),
  waitForRerun: vi.fn(),
}));
vi.mock("../../src/core/ui/run-ui.js", () => ({
  PulseUI: class {
    constructor() {
      Object.assign(this, mock);
    }
  },
}));
let root: string;
const run = () =>
  runRunCommand({
    repo: root,
    agent: "codex",
    output: "text",
    watch: true,
    debounce: 0,
    failFast: false,
    dryRun: false,
    jobs: "lint",
  });
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pulse-watch-test-"));
  writeFileSync(join(root, ".gitlab-ci.yml"), 'lint:\n  script: ["echo lint"]\n');
  mock.waitForRerun.mockResolvedValue("quit");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  rmSync(root, { recursive: true, force: true });
});
it("releases the lock even if UI startup fails", async () => {
  mock.start.mockRejectedValueOnce(new Error("startup failed"));
  await expect(run()).rejects.toThrow("startup failed");
  expect(existsSync(join(root, ".pulse.lock"))).toBe(false);
  expect(mock.stop).toHaveBeenCalledTimes(1);
});
it("never masks a runner exception as a pass", async () => {
  vi.spyOn(Runner.prototype, "run").mockRejectedValueOnce(new Error("runner failed"));
  await expect(run()).rejects.toThrow("runner failed");
  expect(existsSync(join(root, ".pulse.lock"))).toBe(false);
});
it("returns the failing status on watch quit", async () => {
  vi.spyOn(Runner.prototype, "run").mockResolvedValueOnce(
    new RunReport([
      {
        name: "lint",
        status: "failed",
        attempts: 1,
        driver: null,
        errorLog: "failed",
        skipReason: null,
        filesModified: false,
      },
    ]),
  );
  expect(await run()).toBe(1);
});
it("releases the lock if UI cleanup throws", async () => {
  vi.spyOn(Runner.prototype, "run").mockResolvedValueOnce(new RunReport());
  mock.stop.mockImplementationOnce(() => {
    throw new Error("stop failed");
  });
  await expect(run()).rejects.toThrow("stop failed");
  expect(existsSync(join(root, ".pulse.lock"))).toBe(false);
});
it.each([
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const)("aborts active runner and restores listeners after %s", async (name, code) => {
  const initial = process.listeners(name);
  vi.spyOn(Runner.prototype, "run").mockImplementationOnce(async (_jobs, _dryRun, signal) => {
    const listener = process.listeners(name).find((fn) => !initial.includes(fn));
    expect(listener).toBeDefined();
    listener?.(name);
    expect(signal?.aborted).toBe(true);
    return new RunReport();
  });
  expect(await run()).toBe(code);
  expect(process.listeners(name)).toEqual(initial);
  expect(existsSync(join(root, ".pulse.lock"))).toBe(false);
  expect(mock.markDone).not.toHaveBeenCalled();
});
it("runs watch jobs once without a fixer by default", async () => {
  writeFileSync(join(root, ".gitlab-ci.yml"), 'lint:\n  script: ["exit 1"]\n');
  writeFileSync(join(root, ".pulse.yml"), "max_attempts: 5\npush: true\n");
  expect(await run()).toBe(1);
  expect(mock.markDone.mock.calls[0]?.[0]?.jobs[0]?.attempts).toBe(1);
  expect(mock.markDone.mock.calls[0]?.[2]).toBe(false);
});
it("skips history recording when interactive Ctrl+C aborts an in-flight run", async () => {
  let abortRun: (() => void) | null = null;
  mock.setOnAbort.mockImplementation((fn: (() => void) | null) => {
    abortRun = fn;
  });
  vi.spyOn(Runner.prototype, "run").mockImplementationOnce(async (_jobs, _dryRun, signal) => {
    abortRun?.();
    expect(signal?.aborted).toBe(true);
    return new RunReport([
      {
        name: "lint",
        status: "not_run",
        attempts: 1,
        driver: null,
        errorLog: "",
        skipReason: "aborted",
        filesModified: false,
      },
    ]);
  });
  expect(await run()).toBe(130);
  expect(mock.markDone).toHaveBeenCalledTimes(1);
  expect(existsSync(join(root, ".pulse", "history-head.json"))).toBe(false);
});
