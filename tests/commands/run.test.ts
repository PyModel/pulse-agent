// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { execSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runRunCommand } from "../../src/commands/run.js";
import { RunReport } from "../../src/core/models.js";
import { TuiState, buildStatusText } from "../../src/core/ui/state.js";

function git(args: string, cwd: string) {
  execSync(`git ${args}`, {
    cwd,
    stdio: "ignore",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@test.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@test.com",
    },
  });
}

describe("runRunCommand", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = join(tmpdir(), `pulse-cmd-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tmp, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("refuses headless work when another repair owns the repository", async () => {
    writeFileSync(join(tmp, ".gitlab-ci.yml"), "unit:\n  script: ['touch ran']\n");
    writeFileSync(join(tmp, ".pulse.lock"), String(process.pid));
    expect(
      await runRunCommand({
        agent: "codex",
        repo: tmp,
        jobs: "unit",
        output: "json",
        watch: false,
        debounce: 0,
        dryRun: false,
        failFast: false,
      }),
    ).toBe(2);
    expect(existsSync(join(tmp, "ran"))).toBe(false);
    expect(existsSync(join(tmp, ".pulse.lock"))).toBe(true);
  });

  it("does not claim a partial selection passed", async () => {
    writeFileSync(join(tmp, ".gitlab-ci.yml"), "lint:\n  script: ['touch ran']\n");
    await expect(
      runRunCommand({
        agent: "codex",
        repo: tmp,
        jobs: "lint,test",
        output: "json",
        watch: false,
        debounce: 0,
        dryRun: false,
        failFast: false,
      }),
    ).rejects.toThrow("test");
    expect(existsSync(join(tmp, "ran"))).toBe(false);
  });

  it("returns 2 when no CI config found", async () => {
    const code = await runRunCommand({
      agent: "claude",
      repo: tmp,
      maxAttempts: 3,
      output: "text",
      dryRun: false,
      failFast: false,
      push: false,
      watch: false,
      debounce: 3.0,
    });
    expect(code).toBe(2);
    expect(existsSync(join(tmp, ".gitignore"))).toBe(false);
  });

  it("dry-run lists jobs without executing", async () => {
    writeFileSync(
      join(tmp, ".gitlab-ci.yml"),
      `
lint:
  script:
    - echo lint
test:
  script:
    - echo test
`,
    );
    const code = await runRunCommand({
      agent: "claude",
      repo: tmp,
      maxAttempts: 3,
      output: "text",
      dryRun: true,
      failFast: false,
      jobs: "lint,test",
      push: true,
      watch: false,
      debounce: 3.0,
    });
    expect(code).toBe(0);
  });

  it("json output produces valid JSON", async () => {
    writeFileSync(
      join(tmp, ".gitlab-ci.yml"),
      `
lint:
  script:
    - echo lint
`,
    );
    const originalLog = console.log;
    let output = "";
    console.log = (...args: unknown[]) => {
      output += `${args.map(String).join(" ")}\n`;
    };

    const code = await runRunCommand({
      agent: "claude",
      repo: tmp,
      maxAttempts: 1,
      output: "json",
      dryRun: false,
      failFast: false,
      jobs: "lint",
      push: true,
      watch: false,
      debounce: 3.0,
    });

    console.log = originalLog;

    expect(code).toBe(0);
    // Find the JSON block in output
    const jsonStart = output.indexOf("{");
    if (jsonStart >= 0) {
      const jsonEnd = output.lastIndexOf("}");
      const jsonStr = output.slice(jsonStart, jsonEnd + 1);
      const parsed = JSON.parse(jsonStr);
      expect(parsed).toHaveProperty("overall_status");
      expect(parsed).toHaveProperty("jobs");
    }
  });

  it("emits dirty-pre-run warning on stderr when working tree has changes", async () => {
    git("init", tmp);
    git("checkout -b main", tmp);
    git("config user.email test@test.com", tmp);
    git("config user.name test", tmp);
    writeFileSync(join(tmp, "seed.txt"), "seed");
    git("add .", tmp);
    git("commit -m init", tmp);
    writeFileSync(join(tmp, "seed.txt"), "dirty");

    const originalErr = console.error;
    let errOutput = "";
    console.error = (...args: unknown[]) => {
      errOutput += `${args.map(String).join(" ")}\n`;
    };

    await runRunCommand({
      agent: "claude",
      repo: tmp,
      maxAttempts: 1,
      output: "text",
      dryRun: false,
      failFast: false,
      push: true,
      watch: false,
      debounce: 3.0,
    });

    console.error = originalErr;
    expect(errOutput).toContain("uncommitted changes present");
  });

  it("returns 2 for nonexistent repo path", async () => {
    const code = await runRunCommand({
      agent: "claude",
      repo: "/nonexistent/path",
      maxAttempts: 3,
      output: "text",
      dryRun: false,
      failFast: false,
      push: true,
      watch: false,
      debounce: 3.0,
    });
    expect(code).toBe(2);
  });

  it("emits exactly one dirty-pre-run warning in non-TTY plain-text mode", () => {
    git("init", tmp);
    git("checkout -b main", tmp);
    git("config user.email test@test.com", tmp);
    git("config user.name test", tmp);
    mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
    writeFileSync(
      join(tmp, ".github", "workflows", "ci.yml"),
      "jobs:\n  lint:\n    steps:\n      - run: echo ok\n",
    );
    git("add .", tmp);
    git("commit -m init", tmp);
    writeFileSync(join(tmp, "dirty.txt"), "dirty\n");

    const res = spawnSync(
      "bun",
      [resolve("src/cli.ts"), "run", "--repo", tmp, "--jobs", "lint", "--max-attempts", "1"],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(res.status, res.stderr).toBe(0);
    const notices = res.stderr
      .trim()
      .split("\n")
      .filter((line) => line.toLowerCase().includes("uncommitted changes"));
    expect(notices).toHaveLength(1);
  });

  it("reports aborted TuiState runs accurately instead of showing all passed", () => {
    const tui = new TuiState();
    const report = new RunReport(
      [
        {
          name: "job1",
          status: "passed",
          attempts: 1,
          driver: null,
          errorLog: "",
          skipReason: null,
          filesModified: false,
        },
        {
          name: "job2",
          status: "not_run",
          attempts: 1,
          driver: null,
          errorLog: "",
          skipReason: "aborted",
          filesModified: false,
        },
      ],
      "claude",
    );
    tui.markDone(report, null, false, "run_failed");
    expect(tui.state.lastReport?.overallStatus).toBe("failed");
    expect(tui.state.lastReport?.aborted).toBe(1);
    const allPassed =
      tui.state.phase === "done" && tui.state.lastReport?.overallStatus === "passed";
    expect(allPassed).toBe(false);
    expect(buildStatusText(false, true, allPassed, tui.state.lastReport)).toBe(
      "PULSE - Aborted (1 passed, 1 not run)",
    );
  });
});
