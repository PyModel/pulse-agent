import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Runner } from "../../src/core/runner.js";
import { ClaudeCodeDriver } from "../../src/drivers/claude-code.js";
import { CodexDriver } from "../../src/drivers/codex.js";
import { job } from "../helpers.js";

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "pulse-fixer-"));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd, stdio: "ignore" },
    );
  git("init");
  writeFileSync(join(cwd, "value"), "wrong\n");
  git("add", "value");
  git("commit", "-m", "fixture");
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));
function script(body: string) {
  const bin = join(cwd, "local fixer");
  writeFileSync(
    bin,
    `#!/bin/sh
set -eu
${body}
`,
    { mode: 0o700 },
  );
  return bin;
}
const verify = job("value", { script: ["grep -qx correct value"] });
it("does not accept a zero exit from a fixer that changed nothing", async () => {
  const bin = script("exit 0");
  const report = await new Runner(cwd, new CodexDriver(bin)).run([verify]);
  expect(report.jobs[0]?.errorLog).toContain("No verifiable worktree edits");
  expect(report.fixedJobs).toEqual([]);
  expect(report.exitCode()).toBe(1);
});
it("independently confirms the corrected file and reruns the selected suite", async () => {
  const bin = script(`test "$1" = exec
test -z "$GIT_ALLOW_PROTOCOL"
echo correct > value`);
  const report = await new Runner(cwd, new CodexDriver(bin)).run([verify, job("lint")]);
  expect(report.exitCode()).toBe(0);
  expect(report.fixedJobs).toEqual(["value"]);
  expect(report.jobs.map((j) => j.attempts)).toEqual([2, 2]);
});
it("rejects unsuccessful result frames even when edits exist", async () => {
  const bin = script(`echo correct > value
echo '{"type":"result","subtype":"error_during_execution","is_error":true}'`);
  const report = await new Runner(cwd, new ClaudeCodeDriver(bin)).run([verify]);
  expect(report.jobs[0]?.errorLog).toContain("Claude did not return a successful result");
  expect(report.exitCode()).toBe(1);
});
it("accepts a final frame without a trailing newline and drains stderr", async () => {
  const bin = script(`head -c 524288 /dev/zero >&2
echo correct > value
printf '%s' '{"type":"result","subtype":"success","is_error":false,"result":"verified"}'`);
  const report = await new Runner(cwd, new ClaudeCodeDriver(bin)).run([verify]);
  expect(report.fixedJobs).toEqual(["value"]);
});
it("rejects changes to CI configuration even when a failing job now succeeds", async () => {
  const bin = script("echo correct > value; echo x > .pulse.yml");
  const report = await new Runner(cwd, new CodexDriver(bin)).run([verify]);
  expect(report.jobs[0]?.errorLog).toContain("Untracked CI configuration");
  expect(report.exitCode()).toBe(1);
});
