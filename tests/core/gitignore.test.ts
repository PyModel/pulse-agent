// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensurePulseIgnored } from "../../src/core/gitignore.js";

describe("ensurePulseIgnored", () => {
  let tmp: string;
  let gitignore: string;

  beforeEach(() => {
    tmp = join(tmpdir(), `pulse-gitignore-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tmp, { recursive: true });
    gitignore = join(tmp, ".gitignore");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("creates .gitignore when absent", () => {
    const result = ensurePulseIgnored(tmp);
    expect(result.created).toBe(true);
    expect(result.added).toEqual([".pulse/", ".pulse.lock"]);
    expect(existsSync(gitignore)).toBe(true);
    const content = readFileSync(gitignore, "utf-8");
    expect(content).toContain(".pulse/");
    expect(content).toContain(".pulse.lock");
  });

  it("appends missing entries to existing .gitignore", () => {
    writeFileSync(gitignore, "node_modules/\ndist/\n");
    const result = ensurePulseIgnored(tmp);
    expect(result.created).toBe(false);
    expect(result.added).toEqual([".pulse/", ".pulse.lock"]);
    const content = readFileSync(gitignore, "utf-8");
    expect(content).toContain("node_modules/");
    expect(content).toContain("dist/");
    expect(content).toContain(".pulse/");
    expect(content).toContain(".pulse.lock");
  });

  it("is idempotent: no changes when both entries already present", () => {
    writeFileSync(gitignore, "node_modules/\n.pulse/\n.pulse.lock\n");
    const before = readFileSync(gitignore, "utf-8");
    const result = ensurePulseIgnored(tmp);
    expect(result.added).toEqual([]);
    expect(result.created).toBe(false);
    expect(readFileSync(gitignore, "utf-8")).toBe(before);
  });

  it("treats `.pulse` (no trailing slash) as covering `.pulse/`", () => {
    writeFileSync(gitignore, ".pulse\n.pulse.lock\n");
    const result = ensurePulseIgnored(tmp);
    expect(result.added).toEqual([]);
  });

  it("only adds the entry that is actually missing", () => {
    writeFileSync(gitignore, ".pulse/\n");
    const result = ensurePulseIgnored(tmp);
    expect(result.added).toEqual([".pulse.lock"]);
    const content = readFileSync(gitignore, "utf-8");
    const pulseDirCount = content.split("\n").filter((l) => l.trim() === ".pulse/").length;
    expect(pulseDirCount).toBe(1);
    expect(content).toContain(".pulse.lock");
  });

  it("ignores commented and negated lines when checking coverage", () => {
    writeFileSync(gitignore, "# .pulse/\n!.pulse/\n");
    const result = ensurePulseIgnored(tmp);
    expect(result.added).toEqual([".pulse/", ".pulse.lock"]);
  });

  it("preserves existing trailing content separation", () => {
    writeFileSync(gitignore, "node_modules/\n");
    ensurePulseIgnored(tmp);
    const content = readFileSync(gitignore, "utf-8");
    expect(content.startsWith("node_modules/\n")).toBe(true);
    expect(content).toMatch(/node_modules\/\n\n# Pulse/);
  });

  it("running twice does not duplicate entries", () => {
    ensurePulseIgnored(tmp);
    const first = readFileSync(gitignore, "utf-8");
    const result = ensurePulseIgnored(tmp);
    expect(result.added).toEqual([]);
    expect(readFileSync(gitignore, "utf-8")).toBe(first);
  });
});
