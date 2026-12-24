// SPDX-License-Identifier: MIT
// Proves zero hardcoded agent switches outside presets, zero inline eval bridges,
// and zero-code onboarding of arbitrary new CLI coding agents.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDoctorCommand } from "../../src/commands/doctor.js";
import { runGenerateCommand } from "../../src/commands/generate.js";
import { runRunCommand } from "../../src/commands/run.js";
import {
  BUILTIN_PRESETS,
  createDriver,
  listBuiltinAgents,
  parseAgentCmd,
  resolveReadOnlyInvocation,
} from "../../src/drivers/registry.js";

const CLI = resolve("src/cli.ts");

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("Architectural static invariants", () => {
  it("has zero hardcoded ['claude', 'codex'] agent arrays or agent-name switches outside presets", () => {
    const allowedPresetFiles = new Set([
      resolve("src/drivers/registry.ts"),
      resolve("src/drivers/claude-code.ts"),
      resolve("src/drivers/codex.ts"),
    ]);
    const violations: string[] = [];
    for (const file of walkTsFiles(resolve("src"))) {
      if (allowedPresetFiles.has(file)) continue;
      const content = readFileSync(file, "utf8");
      if (/\[\s*["'](?:claude|codex)["']\s*,\s*["'](?:claude|codex)["']\s*\]/.test(content)) {
        violations.push(`${file}: hardcoded ["claude", "codex"] array`);
      }
      if (/===\s*["'](?:claude|codex)["']/.test(content)) {
        violations.push(`${file}: hardcoded agent equality check`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("has zero inline node --eval or python3 -c bridges in src/", () => {
    const violations: string[] = [];
    for (const file of walkTsFiles(resolve("src"))) {
      const content = readFileSync(file, "utf8");
      if (/["']--eval["']|["']python3["']/.test(content)) {
        violations.push(`${file}: contains inline eval or python3 bridge`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("exposes all six built-in CLI presets with both fix and read-only args", () => {
    expect(listBuiltinAgents()).toEqual(["claude", "codex", "pi", "opencode", "omp", "gemini"]);
    for (const name of listBuiltinAgents()) {
      expect(BUILTIN_PRESETS[name]?.fixArgs.length).toBeGreaterThan(0);
      expect(BUILTIN_PRESETS[name]?.readOnlyArgs.length).toBeGreaterThan(0);
      expect(createDriver(name)?.name).toBe(name);
      expect(resolveReadOnlyInvocation(name, "classify", "/tmp")?.binary).toBe(name);
    }
  });
});

describe("Zero-code onboarding of arbitrary new CLI coding agents", () => {
  let cwd: string;
  let originalPath: string | undefined;

  function git(...args: string[]) {
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, stdio: "ignore" },
    );
  }

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "pulse-universal-agent-"));
    originalPath = process.env.PATH;
    mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
    writeFileSync(
      join(cwd, ".github/workflows/ci.yml"),
      "jobs:\n  unit:\n    steps:\n      - run: grep -qx fixed answer.txt\n",
    );
    writeFileSync(join(cwd, "answer.txt"), "broken\n");
    writeFileSync(join(cwd, ".gitignore"), ".pulse/\n.pulse.lock\n*.log\n");
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "seed");
  });

  afterEach(() => {
    if (originalPath === undefined) Reflect.deleteProperty(process.env, "PATH");
    else process.env.PATH = originalPath;
    rmSync(cwd, { recursive: true, force: true });
  });

  it("integrates a brand-new mock agent declared only in .pulse.yml (arg mode) with 0 lines of Pulse code", async () => {
    const bin = join(cwd, "acme-coder");
    writeFileSync(
      bin,
      `#!/bin/sh
set -eu
printf '%s\n' "$@" > "${join(cwd, "acme.log")}"
echo fixed > answer.txt
`,
      { mode: 0o700 },
    );
    writeFileSync(
      join(cwd, ".pulse.yml"),
      `agent: acme-coder
agents:
  acme-coder:
    binary: "${bin}"
    fix_args: ["repair", "--job", "{job}", "--prompt", "{prompt}"]
    read_only_args: ["ask", "{prompt}"]
    prompt_mode: arg
`,
    );
    git("add", ".pulse.yml");
    git("commit", "-qm", "add pulse config");

    const origLog = console.log;
    let out = "";
    console.log = (...args: unknown[]) => {
      out += `${args.map(String).join(" ")}\n`;
    };
    try {
      const code = await runRunCommand({
        agent: "",
        repo: cwd,
        jobs: "unit",
        maxAttempts: 2,
        output: "json",
        dryRun: false,
        failFast: false,
        watch: false,
        debounce: 0,
      });
      expect(code).toBe(0);
    } finally {
      console.log = origLog;
    }

    const parsed = JSON.parse(out);
    expect(parsed.schema_version).toBe(1);
    expect(parsed.agent).toBe("acme-coder");
    expect(parsed.overall_status).toBe("passed");
    expect(parsed.jobs[0]).toMatchObject({
      name: "unit",
      status: "passed",
      attempts: 2,
      files_modified: true,
    });
    expect(readFileSync(join(cwd, "acme.log"), "utf8")).toContain("--job\nunit");

    // Doctor also recognizes the custom agent as available
    let docOut = "";
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      docOut += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
      return true;
    }) as typeof process.stdout.write;
    try {
      await runDoctorCommand({ repo: cwd, output: "json" });
    } finally {
      process.stdout.write = origWrite;
    }
    const doctor = JSON.parse(docOut);
    expect(doctor.agents.configured).toContain("acme-coder");
    expect(doctor.agents.available).toContain("acme-coder");
  });

  it("integrates a brand-new stdin-based CLI agent via --agent-cmd with zero config file", () => {
    const bin = join(cwd, "stdin-coder");
    writeFileSync(
      bin,
      `#!/bin/sh
set -eu
cat > "${join(cwd, "stdin-prompt.log")}"
echo fixed > answer.txt
`,
      { mode: 0o700 },
    );

    const res = spawnSync(
      "bun",
      [
        CLI,
        "run",
        "custom",
        "--agent-cmd",
        `${bin} --mode stdin`,
        "--repo",
        cwd,
        "--jobs",
        "unit",
        "--max-attempts",
        "2",
        "--output",
        "json",
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(res.status, res.stderr).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.schema_version).toBe(1);
    expect(parsed.overall_status).toBe("passed");
    expect(readFileSync(join(cwd, "stdin-prompt.log"), "utf8")).toContain("unit");
  });

  it("supports custom CLI agents in generate command with credential scrubbing", async () => {
    const bin = join(cwd, "gen-agent");
    writeFileSync(
      bin,
      `#!/bin/sh
if [ -n "\${GITHUB_TOKEN:-}" ]; then exit 42; fi
echo 'lint: {script: ["echo ok"]}'
`,
      { mode: 0o700 },
    );
    const prevToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "ghp_superSecretTokenValue1234567890";
    const origLog = console.log;
    let out = "";
    console.log = (...args: unknown[]) => {
      out += `${args.map(String).join(" ")}\n`;
    };
    try {
      const code = await runGenerateCommand({
        agent: "custom",
        agentCmd: `${bin} --readonly {prompt}`,
        repo: cwd,
        output: "json",
        dryRun: false,
      });
      expect(code).toBe(0);
      const parsed = JSON.parse(out);
      expect(parsed.schema_version).toBe(1);
      expect(parsed.generated).toContain("lint:");
    } finally {
      console.log = origLog;
      if (prevToken === undefined) Reflect.deleteProperty(process.env, "GITHUB_TOKEN");
      else process.env.GITHUB_TOKEN = prevToken;
    }
  });

  it("parses JSON and quoted command templates safely without shell injection", () => {
    const fromJson = parseAgentCmd(
      JSON.stringify({
        name: "my-bot",
        binary: "/usr/local/bin/my-bot",
        fix_args: ["fix", "{prompt}"],
        read_only_args: ["read", "{prompt}"],
      }),
    );
    expect(fromJson.name).toBe("my-bot");
    expect(fromJson.promptMode).toBe("arg");

    const fromCmd = parseAgentCmd('my-cli --flag "hello world" {prompt}', "quoted");
    expect(fromCmd.binary).toBe("my-cli");
    expect(fromCmd.fixArgs).toEqual(["--flag", "hello world", "{prompt}"]);

    expect(() => parseAgentCmd('my-cli "unterminated')).toThrow(/Unterminated/);
    expect(() => parseAgentCmd("--bad-binary")).toThrow(/Invalid binary/);
  });

  it("supports custom .pulse.yml agent in --dry-run (without executing it) and trusted read_only_args classification", async () => {
    const marker = join(cwd, "ran-classify.log");
    const bin = join(cwd, "my-custom-cli");
    writeFileSync(
      bin,
      `#!/bin/sh
set -eu
echo "$*" >> "${marker}"
echo '{"unit":"verify"}'
`,
      { mode: 0o700 },
    );
    writeFileSync(
      join(cwd, ".pulse.yml"),
      `agent: my-custom
agents:
  my-custom:
    binary: "${bin}"
    fix_args: ["fix", "{prompt}"]
    read_only_args: ["classify", "{prompt}"]
    prompt_mode: arg
`,
    );
    writeFileSync(join(cwd, "answer.txt"), "fixed\n");
    git("add", ".");
    git("commit", "-qm", "configure custom agent");

    // 1. --dry-run --jobs unit succeeds without executing custom binary
    const dryRes = spawnSync(
      "bun",
      [CLI, "run", "--repo", cwd, "--dry-run", "--jobs", "unit", "--output", "json"],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(dryRes.status, dryRes.stderr).toBe(0);
    const dryParsed = JSON.parse(dryRes.stdout);
    expect(dryParsed.agent).toBe("my-custom");
    expect(dryParsed.runnable_count).toBe(1);
    expect(readFileSync(join(cwd, "answer.txt"), "utf8")).toBe("fixed\n");
    expect(() => readFileSync(marker, "utf8")).toThrow();

    // 2. --dry-run without --jobs refuses to execute repo-defined agent binary for LLM classification
    const dryClassifyRes = spawnSync(
      "bun",
      [CLI, "run", "--repo", cwd, "--dry-run", "--output", "json"],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(dryClassifyRes.status).toBe(1);
    expect(() => readFileSync(marker, "utf8")).toThrow();

    // 3. Trusted pulse run uses custom agent's read_only_args for job classification
    const runRes = spawnSync(
      "bun",
      [CLI, "run", "--repo", cwd, "--max-attempts", "1", "--output", "json"],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(runRes.status, runRes.stderr).toBe(0);
    expect(readFileSync(marker, "utf8")).toContain("classify ");
    expect(JSON.parse(runRes.stdout).overall_status).toBe("passed");
  });
});
