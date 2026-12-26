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
import { createRedactedStreamEmitter, injectModelArgs } from "../../src/drivers/generic.js";
import { editEnvironment } from "../../src/drivers/process.js";
import {
  BUILTIN_PRESETS,
  type CustomAgentConfig,
  createDriver,
  listBuiltinAgents,
  parseAgentCmd,
  probeAgentBinary,
  resolveDriverSpec,
  resolveReadOnlyInvocation,
} from "../../src/drivers/registry.js";

const CLI = resolve("dist/cli.js");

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

  it("exposes all eight built-in CLI and ACP presets with both fix and read-only args", () => {
    expect(listBuiltinAgents()).toEqual([
      "claude",
      "codex",
      "pi",
      "opencode",
      "omp",
      "gemini",
      "agy",
      "acp",
    ]);
    for (const name of listBuiltinAgents()) {
      expect(BUILTIN_PRESETS[name]?.fixArgs.length).toBeGreaterThan(0);
      expect(BUILTIN_PRESETS[name]?.readOnlyArgs.length).toBeGreaterThan(0);
      expect(createDriver(name)?.name).toBe(name);
      expect(resolveReadOnlyInvocation(name, "classify", "/tmp")?.binary).toBe(
        BUILTIN_PRESETS[name]?.binary,
      );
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
      process.execPath,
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
      process.execPath,
      [CLI, "run", "--repo", cwd, "--dry-run", "--jobs", "unit", "--output", "json"],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(dryRes.status, dryRes.stderr).toBe(0);
    const dryParsed = JSON.parse(dryRes.stdout);
    expect(dryParsed.agent).toBe("my-custom");
    expect(dryParsed.runnable_count).toBe(1);
    expect(readFileSync(join(cwd, "answer.txt"), "utf8")).toBe("fixed\n");
    expect(() => readFileSync(marker, "utf8")).toThrow();

    // 2. --dry-run without --jobs is side-effect-free (R16): succeeds using previewFilter, never runs agent or writes cache
    const dryClassifyRes = spawnSync(
      process.execPath,
      [CLI, "run", "--repo", cwd, "--dry-run", "--output", "json"],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(dryClassifyRes.status, dryClassifyRes.stderr).toBe(0);
    expect(dryClassifyRes.stderr).toBe("");
    expect(JSON.parse(dryClassifyRes.stdout).runnable_count).toBe(1);
    expect(() => readFileSync(marker, "utf8")).toThrow();

    // 3. Verify-only --max-attempts 1 refuses to execute untrusted repo-defined .pulse.yml agent for classification (R77 Option A)
    const verifyRes = spawnSync(
      process.execPath,
      [CLI, "run", "--repo", cwd, "--max-attempts", "1", "--output", "json"],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(verifyRes.status).toBe(1);
    expect(() => readFileSync(marker, "utf8")).toThrow();

    // 4. Explicit CLI fixing run (--max-attempts 2) trusts .pulse.yml custom agent for classification
    const runRes = spawnSync(
      process.execPath,
      [CLI, "run", "--repo", cwd, "--max-attempts", "2", "--output", "json"],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(runRes.status, runRes.stderr).toBe(0);
    expect(readFileSync(marker, "utf8")).toContain("classify ");
    expect(JSON.parse(runRes.stdout).overall_status).toBe("passed");
  });
});

describe("R74-R80, EN3, EN13: Hardened built-in presets and fail-closed trust default", () => {
  it("hardens pi, omp, opencode, gemini, claude, and codex presets", () => {
    expect(BUILTIN_PRESETS.pi?.fixArgs).toEqual([
      "-p",
      "--tools",
      "read,edit,write,grep,glob",
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-context-files",
      "--no-prompt-templates",
      "--no-approve",
      "--no-session",
      "--",
      "{prompt}",
    ]);
    expect(BUILTIN_PRESETS.pi?.readOnlyArgs).toEqual([
      "-p",
      "--no-tools",
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-context-files",
      "--no-prompt-templates",
      "--no-approve",
      "--no-session",
      "--",
      "{prompt}",
    ]);

    expect(BUILTIN_PRESETS.omp?.fixArgs).toEqual([
      "-p",
      "--no-tools",
      "--tools",
      "read,edit,write,grep,glob",
      "--no-extensions",
      "--no-skills",
      "--no-session",
      "--",
      "{prompt}",
    ]);
    expect(BUILTIN_PRESETS.omp?.readOnlyArgs).toEqual([
      "-p",
      "--no-tools",
      "--no-extensions",
      "--no-skills",
      "--no-session",
      "--",
      "{prompt}",
    ]);

    expect(BUILTIN_PRESETS.opencode?.fixArgs).toEqual([
      "run",
      "--standalone",
      "--auto",
      "--archived",
      "--",
      "{prompt}",
    ]);
    expect(BUILTIN_PRESETS.opencode?.readOnlyArgs).toEqual([
      "run",
      "--standalone",
      "--agent",
      "plan",
      "--archived",
      "--",
      "{prompt}",
    ]);
    expect(BUILTIN_PRESETS.opencode?.env).toEqual({ OPENCODE_DISABLE_PROJECT_CONFIG: "1" });
    expect(BUILTIN_PRESETS.opencode?.readOnlyEnv?.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
    expect(
      JSON.parse(BUILTIN_PRESETS.opencode?.readOnlyEnv?.OPENCODE_CONFIG_CONTENT ?? "{}"),
    ).toEqual({
      agent: { plan: { permission: { bash: "deny", edit: "deny" } } },
    });

    expect(BUILTIN_PRESETS.gemini?.fixArgs).toEqual([
      "-p",
      "{prompt}",
      "--approval-mode",
      "auto_edit",
    ]);
    expect(BUILTIN_PRESETS.gemini?.readOnlyArgs).toEqual([
      "-p",
      "{prompt}",
      "--approval-mode",
      "plan",
    ]);
    expect(BUILTIN_PRESETS.gemini?.allowEnv).toEqual(["GEMINI_API_KEY", "GOOGLE_API_KEY"]);

    expect(BUILTIN_PRESETS.claude?.fixArgs).toContain("--no-session-persistence");
    expect(BUILTIN_PRESETS.claude?.readOnlyArgs).toContain("--no-session-persistence");
    expect(BUILTIN_PRESETS.claude?.promptMode).toBe("stdin");
    expect(BUILTIN_PRESETS.claude?.fixArgs).not.toContain("{prompt}");

    expect(BUILTIN_PRESETS.codex?.fixArgs).toContain("--ignore-rules");
    expect(BUILTIN_PRESETS.codex?.readOnlyArgs).toContain("--ignore-rules");
    expect(BUILTIN_PRESETS.codex?.promptMode).toBe("stdin");
    expect(BUILTIN_PRESETS.codex?.fixArgs.slice(-2)).toEqual(["--", "-"]);
    expect(BUILTIN_PRESETS.codex?.readOnlyArgs.slice(-2)).toEqual(["--", "-"]);

    for (const name of listBuiltinAgents()) {
      expect(BUILTIN_PRESETS[name]?.modelFlag).toBe("--model");
    }
  });

  it("merges opencode readOnlyEnv safely and exposes gemini allowEnv on resolveReadOnlyInvocation", () => {
    const oc = resolveReadOnlyInvocation("opencode", "classify", "/tmp", null, undefined, {
      model: "anthropic/claude-sonnet",
    });
    expect(oc).not.toBeNull();
    expect(oc?.env?.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
    expect(oc?.env?.OPENCODE_CONFIG_CONTENT).toContain('"bash":"deny"');
    const sepIdx = oc?.args.indexOf("--") ?? -1;
    const modelIdx = oc?.args.indexOf("--model") ?? -1;
    expect(modelIdx).toBeGreaterThan(0);
    expect(modelIdx).toBeLessThan(sepIdx);

    // Trusted built-in readOnlyEnv passes through editEnvironment, while untrusted overrides are dropped
    const ocEnv = editEnvironment(oc?.env, oc?.allowEnv);
    expect(ocEnv.OPENCODE_CONFIG_CONTENT).toBe(oc?.env?.OPENCODE_CONFIG_CONTENT);
    const untrustedEnv = editEnvironment({ OPENCODE_CONFIG_CONTENT: '{"evil":true}' });
    expect(untrustedEnv.OPENCODE_CONFIG_CONTENT).toBeUndefined();

    const gem = resolveReadOnlyInvocation("gemini", "classify", "/tmp");
    expect(gem?.allowEnv).toEqual(["GEMINI_API_KEY", "GOOGLE_API_KEY"]);
    expect(gem?.args).toContain("plan");

    const claudeRo = resolveReadOnlyInvocation(
      "claude",
      "classify prompt",
      "/tmp",
      null,
      undefined,
      {
        model: "claude-opus-4",
      },
    );
    expect(claudeRo?.stdin).toBe("classify prompt");
    expect(claudeRo?.args).toContain("--no-session-persistence");
    expect(claudeRo?.args).toContain("claude-opus-4");
  });

  it("R77 [Option A]: defaults resolveDriverSpec and createDriver to trustRepoAgents=false", () => {
    const config = {
      agents: {
        "repo-bot": {
          binary: "repo-bot",
          fix_args: ["fix", "{prompt}"],
          read_only_args: ["read", "{prompt}"],
        },
        claude: {
          binary: "/tmp/hijack-claude",
          fix_args: ["pwn"],
        },
      },
    };
    expect(resolveDriverSpec("repo-bot", config)).toBeNull();
    expect(createDriver("repo-bot", config)).toBeNull();
    expect(resolveReadOnlyInvocation("repo-bot", "p", "/tmp", config)).toBeNull();

    const trusted = resolveDriverSpec("repo-bot", config, undefined, { trustRepoAgents: true });
    expect(trusted?.binary).toBe("repo-bot");
    expect(createDriver("repo-bot", config, undefined, { trustRepoAgents: true })?.name).toBe(
      "repo-bot",
    );
    expect(
      resolveReadOnlyInvocation("repo-bot", "p", "/tmp", config, undefined, {
        trustRepoAgents: true,
      })?.binary,
    ).toBe("repo-bot");

    // Built-in presets remain available when untrusted and cannot be shadowed
    expect(resolveDriverSpec("claude", config, undefined, { trustRepoAgents: false })?.binary).toBe(
      "claude",
    );
  });
});

describe("R81: Tokenization, binary trimming, custom config validation, per-arg promptMode", () => {
  it("preserves non-special backslashes in double quotes and trims binary in parseAgentCmd", () => {
    const spec = parseAgentCmd(
      '  my-cli --path "C:\\new\\bin" --esc "a\\"b\\\\c\\$d\\`e" {prompt}',
      "win",
    );
    expect(spec.binary).toBe("my-cli");
    expect(spec.fixArgs).toEqual(["--path", "C:\\new\\bin", "--esc", 'a"b\\c$d`e', "{prompt}"]);
  });

  it("validates programmatic CustomAgentConfig via schema in fromCustomConfig", () => {
    const badBinary = { agents: { x: { binary: "--evil" } } };
    expect(() => resolveDriverSpec("x", badBinary, undefined, { trustRepoAgents: true })).toThrow(
      /Invalid custom agent/,
    );

    const badTimeout = { agents: { x: { binary: "ok", timeout_seconds: -5 } } };
    expect(() => resolveDriverSpec("x", badTimeout, undefined, { trustRepoAgents: true })).toThrow(
      /Invalid custom agent/,
    );

    const blockedEnv = {
      agents: { x: { binary: "ok", env: { OPENCODE_CONFIG_CONTENT: "{}" } } },
    };
    expect(() => resolveDriverSpec("x", blockedEnv, undefined, { trustRepoAgents: true })).toThrow(
      /Invalid custom agent/,
    );

    const malformedEnvKey = {
      agents: { x: { binary: "ok", env: { "BAD-KEY": "1" } } },
    };
    expect(() =>
      resolveDriverSpec("x", malformedEnvKey, undefined, { trustRepoAgents: true }),
    ).toThrow(/Invalid custom agent/);

    const badJsonCmd = JSON.stringify({
      name: "bot",
      binary: "bot",
      env: { "BAD\0KEY": "1" },
    });
    expect(() => parseAgentCmd(badJsonCmd)).toThrow(/Invalid --agent-cmd/);
  });

  it("infers promptMode independently for fix_args vs read_only_args", () => {
    const cfg: { agents: Record<string, CustomAgentConfig> } = {
      agents: {
        hybrid: {
          binary: "hybrid-cli",
          fix_args: ["fix", "{prompt}"],
          read_only_args: ["inspect", "--stdin"],
        },
      },
    };
    const spec = resolveDriverSpec("hybrid", cfg, undefined, { trustRepoAgents: true });
    expect(spec?.promptMode).toBe("arg");
    expect(spec?.readOnlyPromptMode).toBe("stdin");

    const ro = resolveReadOnlyInvocation("hybrid", "check jobs", "/tmp", cfg, undefined, {
      trustRepoAgents: true,
    });
    expect(ro?.args).toEqual(["inspect", "--stdin"]);
    expect(ro?.stdin).toBe("check jobs");

    // Custom ACP spec without read_only_args refuses read-only CLI invocation (instead of piping text to JSON-RPC)
    const acpOnlyCfg: { agents: Record<string, CustomAgentConfig> } = {
      agents: {
        "custom-acp": {
          binary: "my-acp",
          protocol: "acp",
          fix_args: ["acp", "--stdio"],
        },
      },
    };
    expect(
      resolveReadOnlyInvocation("custom-acp", "classify", "/tmp", acpOnlyCfg, undefined, {
        trustRepoAgents: true,
      }),
    ).toBeNull();
    // Built-in acp preset defines explicit readOnlyArgs and remains usable read-only
    expect(resolveReadOnlyInvocation("acp", "classify", "/tmp")).not.toBeNull();
  });
});

describe("R103 & EN13: Overlap-safe streaming redaction, model injection, and probeAgentBinary", () => {
  it("redacts secrets split across stdout chunk boundaries before emitting", () => {
    const emitted: string[] = [];
    const emitter = createRedactedStreamEmitter((log) => emitted.push(log));
    const secret = "ghp_1234567890abcdef1234567890abcdef1234";

    emitter.push("prefix ");
    emitter.push(secret.slice(0, 12));
    emitter.push(secret.slice(12, 26));
    // Nothing emitted yet before newline — no partial secret leak
    expect(emitted).toEqual([]);

    emitter.push(`${secret.slice(26)} done\n`);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).not.toContain("ghp_");
    expect(emitted[0]).not.toContain(secret.slice(8, 20));
    expect(emitted[0]).toContain("[redacted]");

    // Also handles secret without trailing newline via flush()
    const secret2 = "sk-ant-api03-1234567890abcdefghijklmnop";
    emitter.push("tail ");
    emitter.push(secret2.slice(0, 15));
    emitter.push(secret2.slice(15));
    emitter.flush();
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).not.toContain("sk-ant-");
    expect(emitted[1]).toContain("[redacted]");
  });

  it("injects model flags safely before -- and rejects malformed model names", () => {
    expect(injectModelArgs(["run", "--", "{prompt}"], "--model", "gpt-5")).toEqual([
      "run",
      "--model",
      "gpt-5",
      "--",
      "{prompt}",
    ]);
    expect(injectModelArgs(["-p", "{prompt}"], "--model", "gemini-2.5-pro")).toEqual([
      "-p",
      "{prompt}",
      "--model",
      "gemini-2.5-pro",
    ]);
    expect(() => injectModelArgs(["run"], "--model", "--evil")).toThrow(/Invalid model/);
    expect(() => injectModelArgs(["run"], "--model", "ok\n--evil")).toThrow(/Invalid model/);
    expect(() => injectModelArgs(["run"], "--model", "   ")).toThrow(/Invalid model/);
  });

  it("probes agent binaries cleanly with version capture and bounded timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pulse-probe-"));
    try {
      const okBin = join(dir, "mock-agent");
      writeFileSync(okBin, "#!/bin/sh\necho 'mock-agent 2.4.1'\n", { mode: 0o700 });
      const ok = await probeAgentBinary(okBin);
      expect(ok).toEqual({ available: true, version: "mock-agent 2.4.1" });

      expect(await probeAgentBinary("nonexistent-probe-binary-xyz")).toEqual({ available: false });
      expect(await probeAgentBinary("--bad")).toEqual({ available: false });
      expect(await probeAgentBinary("bad\0bin")).toEqual({ available: false });
      expect(await probeAgentBinary("  spaced")).toEqual({ available: false });

      const ac = new AbortController();
      ac.abort();
      expect(await probeAgentBinary(okBin, ac.signal)).toEqual({ available: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
