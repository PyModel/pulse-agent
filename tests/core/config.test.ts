// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../../src/core/config.js";

describe("loadConfig", () => {
  let tmp: string;
  let outside: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "pulse-config-"));
    outside = mkdtempSync(join(tmpdir(), "pulse-config-outside-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("returns null when no config file exists", () => {
    expect(loadConfig(tmp)).toBeNull();
  });

  it("parses a partial config (just max_attempts)", () => {
    writeFileSync(join(tmp, ".pulse.yml"), "max_attempts: 5\n");
    expect(loadConfig(tmp)).toEqual({ max_attempts: 5 });
  });

  it("parses a full config", () => {
    const full = `
agent: codex
max_attempts: 7
push: false
jobs:
  include: [lint, test]
  exclude: [deploy]
classification: none
`;
    writeFileSync(join(tmp, ".pulse.yml"), full);
    expect(loadConfig(tmp)).toEqual({
      agent: "codex",
      max_attempts: 7,
      push: false,
      jobs: { include: ["lint", "test"], exclude: ["deploy"] },
      classification: "none",
    });
  });

  it("accepts .pulse.yaml as an alternate filename", () => {
    writeFileSync(join(tmp, ".pulse.yaml"), "agent: claude\n");
    expect(loadConfig(tmp)).toEqual({ agent: "claude" });
  });

  it("returns {} for an empty file", () => {
    writeFileSync(join(tmp, ".pulse.yml"), "");
    expect(loadConfig(tmp)).toEqual({});
  });

  it("throws ConfigError on invalid YAML", () => {
    writeFileSync(join(tmp, ".pulse.yml"), "agent: claude\n  bad indent: [1,\n");
    expect(() => loadConfig(tmp)).toThrow(ConfigError);
  });

  it("throws ConfigError with clear message on unknown field", () => {
    writeFileSync(join(tmp, ".pulse.yml"), "agent: claude\nunknown_field: 42\n");
    expect(() => loadConfig(tmp)).toThrow(/unknown_field/i);
  });

  it("throws ConfigError on invalid agent value", () => {
    writeFileSync(join(tmp, ".pulse.yml"), "agent: gpt4\n");
    expect(() => loadConfig(tmp)).toThrow(ConfigError);
  });

  it("throws ConfigError on invalid max_attempts (zero or > 20) (R25)", () => {
    writeFileSync(join(tmp, ".pulse.yml"), "max_attempts: 0\n");
    expect(() => loadConfig(tmp)).toThrow(ConfigError);

    writeFileSync(join(tmp, ".pulse.yml"), "max_attempts: 21\n");
    expect(() => loadConfig(tmp)).toThrow(ConfigError);

    writeFileSync(join(tmp, ".pulse.yml"), "max_attempts: 20\n");
    expect(loadConfig(tmp)).toEqual({ max_attempts: 20 });
  });

  it("accepts legacy push boolean for backward compatibility (R25)", () => {
    writeFileSync(join(tmp, ".pulse.yml"), "push: true\n");
    expect(loadConfig(tmp)).toEqual({ push: true });
  });

  it("throws ConfigError on invalid classification value", () => {
    writeFileSync(join(tmp, ".pulse.yml"), "classification: heuristic\n");
    expect(() => loadConfig(tmp)).toThrow(ConfigError);
  });

  it("fails closed on dangling .pulse.yml and .pulse.yaml symlinks (R24)", () => {
    symlinkSync(join(outside, "missing.yml"), join(tmp, ".pulse.yml"));
    expect(() => loadConfig(tmp)).toThrow(ConfigError);

    rmSync(join(tmp, ".pulse.yml"), { force: true });
    symlinkSync(join(outside, "missing.yaml"), join(tmp, ".pulse.yaml"));
    expect(() => loadConfig(tmp)).toThrow(ConfigError);
  });

  it("fails closed on escaping .pulse.yml symlink", () => {
    const external = join(outside, "ext.yml");
    writeFileSync(external, "agent: claude\n");
    symlinkSync(external, join(tmp, ".pulse.yml"));
    expect(() => loadConfig(tmp)).toThrow(ConfigError);
  });

  it("accepts custom ACP agents with protocol: acp in .pulse.yml", () => {
    writeFileSync(
      join(tmp, ".pulse.yml"),
      [
        "agent: my-acp",
        "agents:",
        "  my-acp:",
        "    binary: my-acp-bin",
        "    protocol: acp",
        "    fix_args: [acp, --stdio]",
      ].join("\n"),
    );
    expect(loadConfig(tmp)).toEqual({
      agent: "my-acp",
      agents: {
        "my-acp": {
          binary: "my-acp-bin",
          protocol: "acp",
          fix_args: ["acp", "--stdio"],
        },
      },
    });
  });
});
