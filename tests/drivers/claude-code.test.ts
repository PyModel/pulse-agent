// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FixContext } from "../../src/core/models.js";
import {
  ClaudeCodeDriver,
  MAX_ACTIVITY_LINES,
  createClaudeStreamHandler,
  handleStdoutLine,
  parseEvent,
} from "../../src/drivers/claude-code.js";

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

function makeTempRepo(): string {
  const cwd = mkdtempSync(join(tmpdir(), "pulse-claude-test-"));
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
  return cwd;
}

describe("ClaudeCodeDriver", () => {
  it("returns not found with unavailable failureCode when binary missing", async () => {
    const driver = new ClaudeCodeDriver("nonexistent-binary-xyz");
    const result = await driver.fix(ctx());
    expect(result.applied).toBe(false);
    expect(result.reason).toContain("not found in PATH");
    expect(result.failureCode).toBe("unavailable");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("has correct name", () => {
    const driver = new ClaudeCodeDriver();
    expect(driver.name).toBe("claude");
  });

  it("initializes with default timeout", () => {
    const driver = new ClaudeCodeDriver();
    expect(driver.timeoutSeconds).toBe(600);
  });

  it("accepts custom timeout", () => {
    const driver = new ClaudeCodeDriver("claude", 120);
    expect(driver.timeoutSeconds).toBe(120);
  });

  it("onOutput is null by default", () => {
    const driver = new ClaudeCodeDriver();
    expect(driver.onOutput).toBeNull();
  });

  it("R71: preserves real non-zero exitCode and stderr when Claude emits non-JSON before failing", async () => {
    const cwd = makeTempRepo();
    try {
      const bin = join(cwd, "fake-claude-fail");
      writeFileSync(
        bin,
        `#!/bin/sh
echo "not-json-banner"
echo "FATAL_REAL_STDERR_REASON" >&2
exit 7
`,
        { mode: 0o700 },
      );
      const driver = new ClaudeCodeDriver(bin, 10);
      const result = await driver.fix(ctx({ repoRoot: cwd }));
      expect(result.applied).toBe(false);
      expect(result.failureCode).toBe("nonzero_exit");
      expect(result.reason).toContain("exited 7");
      expect(result.driverLog).toContain("FATAL_REAL_STDERR_REASON");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("captures costUsd, durationMs, model flag, and stdin prompt on successful Claude stream", async () => {
    const cwd = makeTempRepo();
    const logDir = mkdtempSync(join(tmpdir(), "pulse-claude-logs-"));
    try {
      const bin = join(cwd, "fake-claude-ok");
      const argsLog = join(logDir, "args.log");
      const stdinLog = join(logDir, "stdin.log");
      writeFileSync(
        bin,
        `#!/bin/sh
printf '%s\n' "$@" > "${argsLog}"
cat > "${stdinLog}"
echo fixed > value
echo '{"type":"result","subtype":"success","is_error":false,"result":"done","total_cost_usd":0.042}'
`,
        { mode: 0o700 },
      );
      const driver = new ClaudeCodeDriver(bin, 10);
      const result = await driver.fix(ctx({ repoRoot: cwd }), undefined, {
        model: "claude-sonnet-4-5",
        allowedPaths: ["value"],
      });
      expect(result.applied).toBe(true);
      expect(result.failureCode).toBe("ok");
      expect(result.costUsd).toBe(0.042);
      expect(result.durationMs).toBeGreaterThanOrEqual(0);

      const args = readFileSync(argsLog, "utf8").trim().split("\n");
      expect(args).toContain("--no-session-persistence");
      expect(args).toContain("--model");
      expect(args).toContain("claude-sonnet-4-5");
      expect(readFileSync(stdinLog, "utf8")).toContain("lint");
    } finally {
      rmSync(logDir, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("parseEvent (R73)", () => {
  it("returns [] for invalid JSON", () => {
    expect(parseEvent("not json")).toEqual([]);
  });

  it("returns [] for unknown event type", () => {
    expect(parseEvent(JSON.stringify({ type: "system" }))).toEqual([]);
  });

  it("accepts a pre-parsed object without re-parsing JSON (R72)", () => {
    expect(
      parseEvent({
        type: "assistant",
        message: { content: [{ type: "text", text: "Direct object" }] },
      }),
    ).toEqual([{ kind: "text", content: "Direct object" }]);
  });

  it("parses assistant text block", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "Hello" }] },
    });
    expect(parseEvent(line)).toEqual([{ kind: "text", content: "Hello" }]);
  });

  it("joins consecutive text blocks with space", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "foo" },
          { type: "text", text: "bar" },
        ],
      },
    });
    expect(parseEvent(line)).toEqual([{ kind: "text", content: "foo bar" }]);
  });

  it("emits text and ALL parallel tool_use blocks in order", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "Inspecting files" },
          { type: "tool_use", name: "Read", input: { file_path: "a.ts" } },
          { type: "tool_use", name: "Read", input: { file_path: "b.ts" } },
          { type: "text", text: "Follow-up note" },
        ],
      },
    });
    expect(parseEvent(line)).toEqual([
      { kind: "text", content: "Inspecting files" },
      { kind: "tool_use", content: "Read: a.ts" },
      { kind: "tool_use", content: "Read: b.ts" },
      { kind: "text", content: "Follow-up note" },
    ]);
  });

  it("parses assistant tool_use with description", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: {
        content: [{ type: "tool_use", name: "Bash", input: { description: "run lint" } }],
      },
    });
    expect(parseEvent(line)).toEqual([{ kind: "tool_use", content: "Bash: run lint" }]);
  });

  it("falls back to command when no description", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: {
        content: [{ type: "tool_use", name: "Bash", input: { command: "ls -la" } }],
      },
    });
    expect(parseEvent(line)).toEqual([{ kind: "tool_use", content: "Bash: ls -la" }]);
  });

  it("parses tool_use without label", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", name: "Bash", input: {} }] },
    });
    expect(parseEvent(line)).toEqual([{ kind: "tool_use", content: "Bash" }]);
  });

  it("parses user tool_result with string content", () => {
    const line = JSON.stringify({
      type: "user",
      message: { content: [{ type: "tool_result", content: "done" }] },
    });
    expect(parseEvent(line)).toEqual([{ kind: "tool_result", content: "done" }]);
  });

  it("emits ALL parallel user tool_result blocks in order", () => {
    const line = JSON.stringify({
      type: "user",
      message: {
        content: [
          { type: "tool_result", content: "first result" },
          { type: "tool_result", content: [{ text: "second" }, { text: "result" }] },
        ],
      },
    });
    expect(parseEvent(line)).toEqual([
      { kind: "tool_result", content: "first result" },
      { kind: "tool_result", content: "second result" },
    ]);
  });

  it("returns [] for empty tool_result content", () => {
    const line = JSON.stringify({
      type: "user",
      message: { content: [{ type: "tool_result", content: "  " }] },
    });
    expect(parseEvent(line)).toEqual([]);
  });

  it("parses result event", () => {
    const line = JSON.stringify({ type: "result", result: "Fixed lint errors" });
    expect(parseEvent(line)).toEqual([{ kind: "result", content: "Fixed lint errors" }]);
  });

  it("returns [] when assistant has no text or tool_use", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "unknown" }] },
    });
    expect(parseEvent(line)).toEqual([]);
  });
});

describe("handleStdoutLine & createClaudeStreamHandler (R71/R72/R73)", () => {
  it("ignores empty lines", () => {
    const activity: string[] = [];
    const emitted: string[] = [];
    const result = handleStdoutLine("   ", activity, "prev", (a) => emitted.push(a.join("|")));
    expect(result).toBe("prev");
    expect(activity).toEqual([]);
    expect(emitted).toEqual([]);
  });

  it("appends text and parallel tool_use events in order and emits once per frame", () => {
    const activity: string[] = [];
    const emitted: string[] = [];
    const line = JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "hi" },
          { type: "tool_use", name: "Read", input: { file_path: "x.ts" } },
          { type: "tool_use", name: "Edit", input: { file_path: "y.ts" } },
        ],
      },
    });
    handleStdoutLine(line, activity, "", (a) => emitted.push(a.join("|")));
    expect(activity).toEqual(["hi", "> Read: x.ts", "> Edit: y.ts"]);
    expect(emitted).toEqual(["hi|> Read: x.ts|> Edit: y.ts"]);
  });

  it("caps activity to MAX_ACTIVITY_LINES and redacts secrets on insert (R72)", () => {
    const activity: string[] = [];
    for (let i = 0; i < MAX_ACTIVITY_LINES + 50; i++) {
      handleStdoutLine(
        {
          type: "assistant",
          message: {
            content: [{ type: "text", text: `line-${i} token=ghp_0123456789abcdef012345` }],
          },
        },
        activity,
        "",
        () => {},
      );
    }
    expect(activity).toHaveLength(MAX_ACTIVITY_LINES);
    expect(activity[0]).toContain("line-50");
    expect(activity[activity.length - 1]).toContain(`line-${MAX_ACTIVITY_LINES + 49}`);
    expect(activity.join("\n")).not.toContain("ghp_0123456789abcdef012345");
  });

  it("truncates long tool_result previews", () => {
    const activity: string[] = [];
    const longContent = "x".repeat(500);
    const line = JSON.stringify({
      type: "user",
      message: { content: [{ type: "tool_result", content: longContent }] },
    });
    handleStdoutLine(line, activity, "", () => {});
    expect(activity[0]).toMatch(/^ {2}x{200}\.\.\.$/);
  });

  it("returns result content as new resultText", () => {
    const line = JSON.stringify({ type: "result", result: "final summary" });
    const result = handleStdoutLine(line, [], "prev", () => {});
    expect(result).toBe("final summary");
  });

  it("R71: never throws synchronously from onStdout and surfaces error in hasError()/finish()", () => {
    const handler = createClaudeStreamHandler(null);
    expect(() => handler.onStdout("not-json-at-all\n")).not.toThrow();
    expect(handler.hasError()).toBe(true);
    expect(handler.getError()).toMatch(/Invalid Claude JSON frame/i);
    expect(() => handler.finish()).toThrow(/Invalid Claude JSON frame/i);
  });
});
