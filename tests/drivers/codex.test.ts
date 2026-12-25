// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FixContext } from "../../src/core/models.js";
import { CodexDriver } from "../../src/drivers/codex.js";

function ctx(overrides: Partial<FixContext> = {}): FixContext {
  return {
    repoRoot: "/tmp",
    jobName: "lint",
    command: "ruff check .",
    script: ["ruff check ."],
    errorLog: "error",
    attempt: 1,
    promptOverride: null,
    ...overrides,
  };
}

describe("CodexDriver", () => {
  it("returns not found with unavailable failureCode when binary missing", async () => {
    const driver = new CodexDriver("nonexistent-binary-xyz");
    const result = await driver.fix(ctx());
    expect(result.applied).toBe(false);
    expect(result.reason).toContain("not found in PATH");
    expect(result.failureCode).toBe("unavailable");
  });

  it("has correct name", () => {
    const driver = new CodexDriver();
    expect(driver.name).toBe("codex");
  });

  it("initializes with default timeout", () => {
    const driver = new CodexDriver();
    expect(driver.timeoutSeconds).toBe(600);
  });

  it("passes --ignore-rules, stdin prompt, model before --, retryDiff, and allowedPaths (R78/R80/EN8/EN13)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pulse-codex-test-"));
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
    try {
      git("init");
      writeFileSync(join(cwd, "value"), "wrong\n");
      git("add", "value");
      git("commit", "-m", "fixture");

      const bin = join(cwd, "fake-codex");
      const logDir = mkdtempSync(join(tmpdir(), "pulse-codex-logs-"));
      try {
        const outArgs = join(logDir, "args.log");
        const outStdin = join(logDir, "stdin.log");
        writeFileSync(
          bin,
          `#!/bin/sh
printf '%s\n' "$@" > "${outArgs}"
cat > "${outStdin}"
echo fixed > value
`,
          { mode: 0o700 },
        );
        const driver = new CodexDriver(bin, 10);
        const result = await driver.fix(ctx({ repoRoot: cwd }), undefined, {
          model: "o3-mini",
          allowedPaths: ["value"],
          timeoutSeconds: 15,
          retryDiff: "-wrong\n+almost",
        });
        expect(result.applied).toBe(true);
        expect(result.failureCode).toBe("ok");
        expect(result.durationMs).toBeGreaterThanOrEqual(0);

        const args = readFileSync(outArgs, "utf8").trim().split("\n");
        expect(args).toContain("--ignore-rules");
        expect(args).toContain("--ignore-user-config");
        const modelIdx = args.indexOf("--model");
        const sepIdx = args.indexOf("--");
        expect(modelIdx).toBeGreaterThan(0);
        expect(args[modelIdx + 1]).toBe("o3-mini");
        expect(modelIdx).toBeLessThan(sepIdx);
        expect(args[sepIdx + 1]).toBe("-");

        const promptStdin = readFileSync(outStdin, "utf8");
        expect(promptStdin).toContain("Previous attempt diff");
        expect(promptStdin).toContain("+almost");
      } finally {
        rmSync(logDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
