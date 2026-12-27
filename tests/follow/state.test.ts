// SPDX-License-Identifier: MIT
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadPlan, planSchema } from "../../src/follow/plan.js";
import { openJournal } from "../../src/follow/journal.js";

let root: string;
const file = (path: string) => join(root, path);
const head = "a".repeat(40),
  next = "b".repeat(40);
const plan = {
  version: 1,
  repo: "owner/demo",
  repositoryId: 123,
  pr: 42,
  actor: "operator",
  head,
  branch: "feat/a",
  base: "main",
  checks: [
    { name: "Verify", appId: 15368, repair: { job: "ci.yml:verify", files: ["a.ts"] } },
    { name: "Policy", appId: 9 },
  ],
  collector: { check: "Policy" },
  verify: ["npm test"],
};
const read = () => loadPlan(file("plan"));
const save = (override = {}) =>
  writeFileSync(file("plan"), JSON.stringify({ ...plan, ...override }), { mode: 0o600 });
const open = () => {
  const { plan, identity, assertCurrent } = read();
  return openJournal(plan, identity, new AbortController().signal, assertCurrent);
};
beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "pulse-follow-state-"));
  vi.stubEnv("HOME", root);
  save();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
it.each([
  { head: "main" },
  { pr: 0 },
  { branch: "main" },
  { branch: "../other" },
  { branch: "release-please--branches--main" },
  { verify: [] },
  { verify: [" "] },
  { verify: ["# npm test"] },
  { checks: [] },
  { checks: [plan.checks[0], plan.checks[0]] },
  { collector: "./script" },
  { collector: { check: "Verify" } },
  { collector: { check: "other" } },
  { maxRounds: 100 },
  { merge: true },
])("rejects unsafe plan %#", (change) => {
  expect(planSchema.safeParse({ ...plan, ...change }).success).toBe(false);
});
it("rejects a collector or plan from a checkout, including outside the current directory", () => {
  mkdirSync(file(".git"));
  expect(read).toThrow("outside Git");
});
it("checks owner permissions, links and execution bits", () => {
  const script = file("cmd");
  writeFileSync(script, "echo test", { mode: 0o600 });
  save({ collector: script });
  expect(read).toThrow("permissions");
  chmodSync(script, 0o700);
  symlinkSync(script, file("link"));
  save({ collector: file("link") });
  expect(read).toThrow();
  save({ collector: script });
  chmodSync(file("plan"), 0o622);
  expect(read).toThrow("permissions");
});
it("invalidates a collector changed after admission", () => {
  const script = file("cmd");
  writeFileSync(script, "echo test", { mode: 0o700 });
  save({ collector: script });
  const loaded = read();
  writeFileSync(script, "echo newer");
  expect(loaded.assertCurrent).toThrow("changed");
  expect(read().identity).not.toBe(loaded.identity);
});
it("excludes another writer, preserves intent on restart and refuses a different plan", () => {
  const lock = open();
  try {
    expect(open).toThrow();
    lock.current.pending = { action: "push", commit: next };
    lock.current.rounds = 1;
    lock.save();
  } finally {
    lock.close();
  }
  const copy = open();
  try {
    expect(copy.current).toEqual(lock.current);
    save({ actor: "changed", head: next });
    expect(copy.assertCurrent).toThrow("changed");
  } finally {
    copy.close();
  }
  expect(open).toThrow("different plan");
});
it("blocks both external state changes and corrupt restarts", () => {
  const lock = open();
  try {
    lock.save();
    const dir = file(".local/state/pulse-agent/follow");
    writeFileSync(
      join(
        dir,
        readdirSync(dir).find((n) => n.endsWith(".json"))!,
      ),
      "{",
    );
    expect(lock.save).toThrow("state changed");
  } finally {
    lock.close();
  }
  expect(open).toThrow();
});
