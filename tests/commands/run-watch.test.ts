// SPDX-License-Identifier: MIT
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runRunCommand } from "../../src/commands/run.js";
import { RunReport } from "../../src/core/models.js";
import { Runner } from "../../src/core/runner.js";
import * as watcher from "../../src/core/watcher.js";

let root: string;
const run = (overrides: Partial<Parameters<typeof runRunCommand>[0]> = {}) =>
  runRunCommand({
    repo: root,
    agent: "codex",
    output: "text",
    watch: true,
    debounce: 0,
    failFast: false,
    dryRun: false,
    jobs: "lint",
    ...overrides,
  });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pulse-watch-test-"));
  writeFileSync(join(root, ".gitlab-ci.yml"), 'lint:\n  script: ["echo lint"]\n');
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it("never masks a runner exception as a pass and releases the lock", async () => {
  vi.spyOn(Runner.prototype, "run").mockRejectedValueOnce(new Error("runner failed"));
  await expect(run()).rejects.toThrow("runner failed");
  expect(existsSync(join(root, ".pulse", ".pulse.lock"))).toBe(false);
});

it("returns the failing status in plain non-watch mode", async () => {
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
  expect(await run({ watch: false })).toBe(1);
});

it("releases the lock if watcher throws during watch wait", async () => {
  vi.spyOn(Runner.prototype, "run").mockResolvedValueOnce(new RunReport());
  vi.spyOn(watcher, "waitForChangeThenIdle").mockRejectedValueOnce(new Error("watch failed"));
  await expect(run()).rejects.toThrow("watch failed");
  expect(existsSync(join(root, ".pulse", ".pulse.lock"))).toBe(false);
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
  expect(existsSync(join(root, ".pulse", ".pulse.lock"))).toBe(false);
  expect(existsSync(join(root, ".pulse", "history-head.json"))).toBe(false);
});

it("runs watch jobs once without a fixer by default", async () => {
  writeFileSync(join(root, ".gitlab-ci.yml"), 'lint:\n  script: ["exit 1"]\n');
  writeFileSync(join(root, ".pulse.yml"), "max_attempts: 5\npush: true\n");
  const initial = process.listeners("SIGINT");
  vi.spyOn(watcher, "waitForChangeThenIdle").mockImplementationOnce(async () => {
    const listener = process.listeners("SIGINT").find((fn) => !initial.includes(fn));
    listener?.("SIGINT");
    throw new watcher.AbortedError();
  });
  expect(await run()).toBe(130);
  expect(existsSync(join(root, ".pulse", ".pulse.lock"))).toBe(false);
});
