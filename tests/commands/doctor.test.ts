// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDoctorCommand } from "../../src/commands/doctor.js";

describe("runDoctorCommand", () => {
  let tmp: string;
  let captured: string;
  let originalWrite: typeof process.stdout.write;
  let origPath: string | undefined;
  let origNoColor: string | undefined;

  beforeEach(() => {
    tmp = join(tmpdir(), `pulse-doctor-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tmp, { recursive: true });
    captured = "";
    originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
      return true;
    }) as typeof process.stdout.write;
    origPath = process.env.PATH;
    origNoColor = process.env.NO_COLOR;
  });

  afterEach(() => {
    process.stdout.write = originalWrite;
    if (origPath === undefined) Reflect.deleteProperty(process.env, "PATH");
    else process.env.PATH = origPath;
    if (origNoColor === undefined) Reflect.deleteProperty(process.env, "NO_COLOR");
    else process.env.NO_COLOR = origNoColor;
    rmSync(tmp, { recursive: true, force: true });
  });

  it("returns 2 for nonexistent repo path", async () => {
    const code = await runDoctorCommand({ repo: "/nonexistent/xyz", output: "text" });
    expect(code).toBe(2);
  });

  it("reports failures for an empty directory (no git, no CI)", async () => {
    const code = await runDoctorCommand({ repo: tmp, output: "json" });
    expect(code).toBe(1);
    const parsed = JSON.parse(captured);
    const byName = Object.fromEntries(
      parsed.checks.map((c: { name: string; status: string }) => [c.name, c.status]),
    );
    expect(byName["Git repository"]).toBe("fail");
    expect(byName["CI config"]).toBe("fail");
    expect(byName["Jobs parseable"]).toBe("skip");
  });

  it("passes deterministically with exit 0 when git, CI config, jobs, and an agent CLI are available (R107)", async () => {
    execFileSync("git", ["init", "-q", tmp]);
    writeFileSync(
      join(tmp, ".gitlab-ci.yml"),
      "stages:\n  - test\n\nlint:\n  stage: test\n  script:\n    - echo hi\n",
    );
    const binDir = join(tmp, ".fake-bin");
    mkdirSync(binDir, { recursive: true });
    const fakeClaude = join(binDir, "claude");
    writeFileSync(fakeClaude, "#!/bin/sh\necho 1.0.0\n");
    chmodSync(fakeClaude, 0o755);
    process.env.PATH = `${binDir}:${origPath ?? ""}`;

    const code = await runDoctorCommand({ repo: tmp, output: "json" });
    const parsed = JSON.parse(captured);
    const byName = Object.fromEntries(
      parsed.checks.map((c: { name: string; status: string }) => [c.name, c.status]),
    );
    expect(byName["Git repository"]).toBe("pass");
    expect(byName["CI config"]).toBe("pass");
    expect(byName["Jobs parseable"]).toBe("pass");
    expect(byName["Agent CLI"]).toBe("pass");
    expect(parsed.agents.available).toContain("claude");
    expect(code).toBe(0);
  });

  it("does not leave a cache directory during diagnosis", async () => {
    await runDoctorCommand({ repo: tmp, output: "json" });
    expect(existsSync(join(tmp, ".pulse"))).toBe(false);
  });
  it("rejects a symlink cache", async () => {
    symlinkSync(tmp, join(tmp, ".pulse"));
    await runDoctorCommand({ repo: tmp, output: "json" });
    expect(JSON.parse(captured).checks).toContainEqual(
      expect.objectContaining({ name: "Write permissions", status: "fail" }),
    );
  });
  it("does not accept an empty .git directory as a working repository", async () => {
    mkdirSync(join(tmp, ".git"));
    await runDoctorCommand({ repo: tmp, output: "json" });
    expect(JSON.parse(captured).checks).toContainEqual(
      expect.objectContaining({ name: "Git repository", status: "fail" }),
    );
  });
  it("text output includes PULSE branding, summary line, and honors NO_COLOR (EN16)", async () => {
    process.env.NO_COLOR = "1";
    const code = await runDoctorCommand({ repo: tmp, output: "text" });
    expect(code).toBe(1);
    expect(captured).not.toContain("\x1b[");
    expect(captured).toContain("PULSE");
    expect(captured).toContain("failed");
  });
});
