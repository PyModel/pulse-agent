// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runGenerateCommand } from "../../src/commands/generate.js";

describe("runGenerateCommand", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = join(tmpdir(), `pulse-gen-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tmp, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("dry-run shows repo analysis without LLM call", async () => {
    writeFileSync(join(tmp, "package.json"), '{"name":"test","devDependencies":{"vitest":"^1.0"}}');
    writeFileSync(join(tmp, "tsconfig.json"), "{}");

    const code = await runGenerateCommand({
      agent: "claude",
      repo: tmp,
      output: "text",
      dryRun: true,
    });
    expect(code).toBe(0);
  });

  it("dry-run with json output", async () => {
    writeFileSync(join(tmp, "pyproject.toml"), '[project]\nname = "foo"');

    const originalLog = console.log;
    let output = "";
    console.log = (...args: unknown[]) => {
      output += `${args.map(String).join(" ")}\n`;
    };

    const code = await runGenerateCommand({
      agent: "claude",
      repo: tmp,
      output: "json",
      dryRun: true,
    });

    console.log = originalLog;
    expect(code).toBe(0);

    expect(JSON.parse(output)).toHaveProperty("languages");
  });
  async function generate(body: string, agent = "claude", signal?: AbortSignal) {
    const old = process.env.PATH;
    const originalLog = console.log;
    const lines: string[] = [];
    try {
      console.log = (line: string) => lines.push(line);
      process.env.PATH = `${tmp}:/usr/bin:/bin`;
      writeFileSync(
        join(tmp, agent),
        `#!/bin/sh
printf '%s\n' "$@" > args
${body}
`,
        { mode: 0o700 },
      );
      const code = await runGenerateCommand({
        agent,
        repo: tmp,
        output: "json",
        dryRun: false,
        signal,
      });
      return { code, lines };
    } finally {
      console.log = originalLog;
      if (old === undefined) Reflect.deleteProperty(process.env, "PATH");
      else process.env.PATH = old;
    }
  }
  it.each(["claude", "codex"])(
    "requests read-only YAML from %s with one JSON response",
    async (agent) => {
      writeFileSync(join(tmp, "Makefile"), "PASSWORD=fixture-value");
      const { code, lines } = await generate("echo 'lint: {script: echo ok}'", agent);
      expect(code).toBe(0);
      const args = readFileSync(join(tmp, "args"), "utf8");
      expect(args).toContain(agent === "claude" ? "--restricted" : "read-only");
      expect(args).not.toContain("fixture-value");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] ?? "")).toHaveProperty("generated");
    },
  );
  it.each(["exit 0", "echo 'bad: ['", "echo refused", "exit 3"])(
    "rejects invalid output or failure from %s",
    async (body) => {
      const result = await generate(body);
      expect(result.code).toBe(1);
      expect(result.lines).toHaveLength(0);
    },
  );
  it("drains the child and removes signal handlers on cancellation", async () => {
    const before = ["SIGINT", "SIGTERM", "SIGHUP"].map((s) => process.listenerCount(s));
    const controller = new AbortController();
    const inFlight = generate("echo $$ > leader; exec sleep 10", "codex", controller.signal);
    const file = join(tmp, "leader");
    const deadline = performance.now() + 2000;
    while (
      (!existsSync(file) || !readFileSync(file, "utf8").trim()) &&
      performance.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    controller.abort();
    expect((await inFlight).code).toBe(130);
    const pid = Number(readFileSync(file, "utf8"));
    expect(pid).toBeGreaterThan(1);
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    expect(["SIGINT", "SIGTERM", "SIGHUP"].map((s) => process.listenerCount(s))).toEqual(before);
  });
  it("does not start an agent on pre-cancellation", async () => {
    const abort = new AbortController();
    abort.abort();
    expect((await generate("exit 0", "claude", abort.signal)).code).toBe(130);
    expect(existsSync(join(tmp, "args"))).toBe(false);
  });
  it("returns 2 for nonexistent repo path", async () => {
    const code = await runGenerateCommand({
      agent: "claude",
      repo: "/nonexistent/path",
      output: "text",
      dryRun: false,
    });
    expect(code).toBe(2);
  });
});
