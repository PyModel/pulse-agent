// SPDX-License-Identifier: MIT
// Proves 100% JSON/NDJSON schema conformance across every CLI subcommand,
// self-contained integration export, and end-to-end MCP server conformance.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  IntegrateOutputSchema,
  buildMcpConfig,
  buildSelfContainedSkill,
  resolvePulseCliPath,
} from "../../src/commands/integrate.js";
import { createPulseMcpServer, shutdownPulseMcpServer } from "../../src/commands/mcp.js";
import { runRunCommand } from "../../src/commands/run.js";
import {
  DoctorOutputSchema,
  ErrorOutputSchema,
  GateVerdictOutputSchema,
  GenerateDryRunOutputSchema,
  HistoryOutputSchema,
  RunDryRunOutputSchema,
  RunEventSchema,
  RunOutputSchema,
} from "../../src/core/protocol.js";

const CLI = resolve("dist/cli.js");
const EXAMPLE_GATE = resolve("examples/gate-input.example.json");

function runCli(args: string[], options: { cwd?: string; input?: string } = {}) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: options.cwd,
    input: options.input,
    encoding: "utf8",
    timeout: 10_000,
  });
  if (res.error) throw res.error;
  return res;
}

it("exports the canonical skill and only substitutes the CLI command", () => {
  const skill = readFileSync(resolve("skills/pulse/SKILL.md"), "utf8");
  expect(buildSelfContainedSkill()).toBe(skill);
  const custom = buildSelfContainedSkill("/opt/bin/agent");
  expect(custom).toContain("/opt/bin/agent pr OWNER/REPO NUMBER --expect-head SHA");
  expect(custom).toContain("--require-check NAME");
  expect(custom).toContain("pulse_pr_status");
  expect(custom).toContain("pulse://skill");
  expect(custom).toContain("name: pulse");
  expect(custom).not.toContain("`pulse ");
});

describe("100% CLI JSON/NDJSON Schema conformance & integrate", () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "pulse-protocol-"));
    mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
    writeFileSync(
      join(cwd, ".github/workflows/ci.yml"),
      "jobs:\n  lint:\n    steps:\n      - run: echo lint-ok\n  deploy:\n    steps:\n      - run: echo nope\n",
    );
    writeFileSync(join(cwd, "package.json"), '{"name":"demo","scripts":{"test":"echo ok"}}');
    execFileSync("git", ["init", "-q"], { cwd });
  });

  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  it("validates doctor, run --dry-run, run json, run ndjson, history, generate --dry-run, gate, and integrate", async () => {
    // doctor
    const doc = runCli(["doctor", "--repo", cwd, "--output", "json"]);
    expect([0, 1]).toContain(doc.status);
    expect(() => DoctorOutputSchema.parse(JSON.parse(doc.stdout))).not.toThrow();

    // run --dry-run --output json (zero plain-text leak)
    const dry = runCli(["run", "--repo", cwd, "--jobs", "lint", "--dry-run", "--output", "json"]);
    expect(dry.status).toBe(0);
    const dryParsed = RunDryRunOutputSchema.parse(JSON.parse(dry.stdout));
    expect(dryParsed.runnable_count).toBe(1);
    expect(dryParsed.skipped_count).toBe(1);

    // run --output json
    const runJson = runCli([
      "run",
      "--repo",
      cwd,
      "--jobs",
      "lint",
      "--max-attempts",
      "1",
      "--output",
      "json",
    ]);
    expect(runJson.status).toBe(0);
    expect(RunOutputSchema.parse(JSON.parse(runJson.stdout)).overall_status).toBe("passed");

    // run --output ndjson
    const runNd = runCli([
      "run",
      "--repo",
      cwd,
      "--jobs",
      "lint",
      "--max-attempts",
      "1",
      "--output",
      "ndjson",
    ]);
    expect(runNd.status).toBe(0);
    const lines = runNd.stdout
      .trim()
      .split("\n")
      .map((l) => RunEventSchema.parse(JSON.parse(l)));
    expect(lines.map((e) => e.type)).toEqual([
      "run_start",
      "job_start",
      "job_finish",
      "run_finish",
    ]);

    // history
    const hist = runCli(["history", "--repo", cwd, "--output", "json"]);
    expect(hist.status).toBe(0);
    const histParsed = HistoryOutputSchema.parse(JSON.parse(hist.stdout));
    expect(histParsed.ongoing.length + histParsed.finalized.length).toBeGreaterThan(0);

    // generate --dry-run
    const gen = runCli(["generate", "codex", "--repo", cwd, "--dry-run", "--output", "json"]);
    expect(gen.status).toBe(0);
    expect(() => GenerateDryRunOutputSchema.parse(JSON.parse(gen.stdout))).not.toThrow();

    // gate file & gate stdin (-) without Python
    const gateFile = runCli(["gate", EXAMPLE_GATE]);
    expect(gateFile.status).toBe(0);
    expect(GateVerdictOutputSchema.parse(JSON.parse(gateFile.stdout)).may_land).toBe(true);

    const gateStdin = runCli(["gate", "-"], { input: readFileSync(EXAMPLE_GATE, "utf8") });
    expect(gateStdin.status).toBe(0);
    expect(GateVerdictOutputSchema.parse(JSON.parse(gateStdin.stdout)).verdict).toBe("0_HUMAN");

    // integrate --output json and self-contained skill check
    const integ = runCli(["integrate", "--output", "json"]);
    expect(integ.status).toBe(0);
    const integParsed = IntegrateOutputSchema.parse(JSON.parse(integ.stdout));
    expect(integParsed.skill_markdown).not.toContain("../../vendor/");
    expect(integParsed.mcp.mcpServers.pulse.args).toContain("mcp");
    expect(existsSync(integParsed.cli_path)).toBe(true);
    expect(existsSync(integParsed.mcp.mcpServers.pulse.args[0] ?? "")).toBe(true);

    // integrate validation: rejects non-all format with --output json and unsafe --command
    const badFormat = runCli(["integrate", "--format", "mcp", "--output", "json"]);
    expect(badFormat.status).toBe(2);
    expect(() => ErrorOutputSchema.parse(JSON.parse(badFormat.stderr))).not.toThrow();

    const badCmd = runCli(["integrate", "--command", "pulse;rm -rf /", "--output", "json"]);
    expect(badCmd.status).toBe(2);
    expect(() => ErrorOutputSchema.parse(JSON.parse(badCmd.stderr))).not.toThrow();

    // ErrorOutputSchema on invalid repo, bad --limit, and invalid .pulse.yml
    const badDoc = runCli(["doctor", "--repo", join(cwd, "missing"), "--output", "json"]);
    expect(badDoc.status).toBe(2);
    expect(() => ErrorOutputSchema.parse(JSON.parse(badDoc.stderr))).not.toThrow();

    const badHist = runCli(["history", "--repo", cwd, "--limit", "abc", "--output", "json"]);
    expect(badHist.status).toBe(2);
    expect(() => ErrorOutputSchema.parse(JSON.parse(badHist.stderr))).not.toThrow();

    // gate failing verdict (exit 1) and invalid JSON (exit 2 without echoing raw input)
    const failingEvidence = JSON.parse(readFileSync(EXAMPLE_GATE, "utf8"));
    failingEvidence.draft = true;
    const gateFail = runCli(["gate", "-"], { input: JSON.stringify(failingEvidence) });
    expect(gateFail.status).toBe(1);
    expect(GateVerdictOutputSchema.parse(JSON.parse(gateFail.stdout)).may_land).toBe(false);

    const gateBad = runCli(["gate", "-"], { input: "SECRET_RAW_PAYLOAD_XYZ{" });
    expect(gateBad.status).toBe(2);
    expect(gateBad.stderr).toContain("input: not JSON");
    expect(gateBad.stderr).not.toContain("SECRET_RAW_PAYLOAD_XYZ");

    // empty-repo dry-run json & ndjson obey RunDryRunOutputSchema / RunEventSchema
    const emptyRepo = mkdtempSync(join(tmpdir(), "pulse-empty-"));
    try {
      const emptyDry = runCli(["run", "--repo", emptyRepo, "--dry-run", "--output", "json"]);
      expect(emptyDry.status).toBe(0);
      expect(RunDryRunOutputSchema.parse(JSON.parse(emptyDry.stdout)).runnable_count).toBe(0);

      const emptyNd = runCli(["run", "--repo", emptyRepo, "--dry-run", "--output", "ndjson"]);
      expect(emptyNd.status).toBe(0);
      const ev = RunEventSchema.parse(JSON.parse(emptyNd.stdout.trim()));
      expect(ev.type).toBe("dry_run");
    } finally {
      rmSync(emptyRepo, { recursive: true, force: true });
    }

    // doctor reports invalid .pulse.yml as a failing check
    writeFileSync(join(cwd, ".pulse.yml"), "max_attempts: -5\n");
    const docInvalid = runCli(["doctor", "--repo", cwd, "--output", "json"]);
    expect(docInvalid.status).toBe(1);
    const docInvalidParsed = DoctorOutputSchema.parse(JSON.parse(docInvalid.stdout));
    expect(
      docInvalidParsed.checks.some((c) => c.name === "Pulse config" && c.status === "fail"),
    ).toBe(true);
    rmSync(join(cwd, ".pulse.yml"), { force: true });

    // Checked-in SKILL.md also has zero broken relative vendor links
    const skillMd = readFileSync(resolve("skills/pulse/SKILL.md"), "utf8");
    expect(skillMd).not.toContain("../../vendor/");

    // Pure-Node text mode runs without Bun or OpenTUI (unmocked runRunCommand falls back to plain-runner)
    const plainCode = await runRunCommand({
      agent: "claude",
      repo: cwd,
      jobs: "lint",
      maxAttempts: 1,
      output: "text",
      dryRun: false,
      failFast: false,
      watch: false,
      debounce: 0,
    });
    expect(plainCode).toBe(0);
    expect(existsSync(join(cwd, ".pulse.lock"))).toBe(false);
  }, 15_000);

  it("supports native TS gate subcommands and safe unbuilt integrate fallback (EN6, R101)", () => {
    const gateDecide = runCli(["gate", "decide", EXAMPLE_GATE]);
    expect(gateDecide.status).toBe(0);
    expect(GateVerdictOutputSchema.parse(JSON.parse(gateDecide.stdout)).may_land).toBe(true);

    writeFileSync(join(cwd, "POLICY.md"), "# Policy\n");
    const gateChain = runCli(["gate", "policy-chain", "--root", cwd, "package.json"]);
    expect(gateChain.status, gateChain.stderr).toBe(0);
    expect(JSON.parse(gateChain.stdout).paths["package.json"]).toEqual(["POLICY.md"]);

    const git = (...args: string[]) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=t@e.invalid",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd },
      );
    git("add", ".");
    git("commit", "-qm", "init");

    const gateHealth = runCli([
      "gate",
      "health",
      "--repo",
      cwd,
      "--branch",
      "HEAD",
      "--since",
      "2020-01-01",
    ]);
    expect([0, 1]).toContain(gateHealth.status);
    expect(typeof JSON.parse(gateHealth.stdout).merged).toBe("number");

    const gateSetup = runCli(["gate", "setup", "--repo", cwd, "--ref", "HEAD"]);
    expect(gateSetup.status).toBe(1);
    expect(JSON.parse(gateSetup.stdout).ready).toBe(false);

    const unbuiltDir = mkdtempSync(join(tmpdir(), "pulse-unbuilt-"));
    try {
      mkdirSync(join(unbuiltDir, "src", "commands"), { recursive: true });
      writeFileSync(join(unbuiltDir, "src", "cli.ts"), "// stub\n");
      const unbuiltCfg = buildMcpConfig(undefined, {
        baseDir: join(unbuiltDir, "src", "commands"),
      });
      expect(unbuiltCfg.mcpServers.pulse.command).toBe("bun");
      expect(unbuiltCfg.mcpServers.pulse.args[0]).toContain("cli.ts");
      const emptyDir = mkdtempSync(join(tmpdir(), "pulse-nocli-"));
      try {
        expect(() => resolvePulseCliPath({ baseDir: emptyDir })).toThrow(/build:pulse/);
      } finally {
        rmSync(emptyDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(unbuiltDir, { recursive: true, force: true });
    }
  }, 15_000);
});

async function checkDoctorAgentDiscovery(client: Client, repo: string) {
  const bin = mkdtempSync(join(tmpdir(), "pulse-mcp-doctor-"));
  const originalPath = process.env.PATH;
  const doctor = () => client.callTool({ name: "pulse_doctor", arguments: { repo } });
  try {
    // Keep real Git, but do not depend on coding agents installed on the host.
    const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    symlinkSync(git, join(bin, "git"));
    process.env.PATH = bin;

    const missing = await doctor();
    expect(missing.isError).toBe(true);
    expect(missing.structuredContent).toMatchObject({
      ok: false,
      agents: { available: [] },
      checks: expect.arrayContaining([
        expect.objectContaining({ name: "Git repository", status: "pass" }),
        expect.objectContaining({ name: "Agent CLI", status: "fail" }),
      ]),
    });

    writeFileSync(join(bin, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const found = await doctor();
    expect(found.isError).toBe(false);
    const report = JSON.parse((found.content as Array<{ text: string }>)[0]?.text ?? "{}");
    expect(report).toEqual(found.structuredContent);
    expect(report.ok).toBe(true);
    expect(Array.isArray(report.checks)).toBe(true);
    expect(report.agents.builtin).toContain("claude");
    expect(report.agents.available).toEqual(["codex"]);
    expect(report.checks).toContainEqual(
      expect.objectContaining({ name: "Agent CLI", status: "pass" }),
    );
  } finally {
    if (originalPath === undefined) Reflect.deleteProperty(process.env, "PATH");
    else process.env.PATH = originalPath;
    rmSync(bin, { recursive: true, force: true });
  }
}

describe("Pulse stdio MCP server end-to-end conformance", () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "pulse-mcp-e2e-"));
    mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
    writeFileSync(
      join(cwd, ".github/workflows/ci.yml"),
      [
        "jobs:",
        "  unit:",
        "    steps:",
        "      - run: grep -qx green target.txt",
        "  unsupported:",
        "    steps:",
        "      - uses: actions/upload-artifact@v4",
        "        with:",
        "          name: build-log",
        "      - run: echo unsupported-step",
      ].join("\n"),
    );
    writeFileSync(join(cwd, "target.txt"), "red\n");
    writeFileSync(join(cwd, ".gitignore"), ".pulse/\n.pulse.lock\n");
    writeFileSync(join(cwd, "POLICY.md"), "# POLICY\n");
    const git = (...args: string[]) =>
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
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-qm", "init");
  });

  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  it("enforces secure defaults: blocks out-of-root paths and disables agent_cmd unless opted in", async () => {
    // R14: Reject empty strings in allowedRoots and eliminate existence oracle
    expect(() => createPulseMcpServer({ allowedRoots: [""] })).toThrow(/empty/i);
    expect(() => createPulseMcpServer({ allowedRoots: [] })).toThrow(/empty/i);

    const defaultServer = createPulseMcpServer();
    const client = new Client({ name: "untrusted-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([defaultServer.connect(st), client.connect(ct)]);
    try {
      const blockedExisting = await client.callTool({
        name: "pulse_list_jobs",
        arguments: { repo: cwd },
      });
      const blockedMissing = await client.callTool({
        name: "pulse_list_jobs",
        arguments: { repo: join(cwd, "definitely-does-not-exist-xyz") },
      });
      expect(blockedExisting.isError).toBe(true);
      expect(blockedMissing.isError).toBe(true);
      const textExisting = (blockedExisting.content as Array<{ text: string }>)[0]?.text ?? "";
      const textMissing = (blockedMissing.content as Array<{ text: string }>)[0]?.text ?? "";
      // Uniform error: no existence oracle and no leaked resolved path
      expect(textExisting).toBe(textMissing);
      expect(textExisting).toContain("outside allowed");
      expect(textExisting).not.toContain(cwd);
    } finally {
      await client.close();
      await shutdownPulseMcpServer(defaultServer);
    }

    const scopedServer = createPulseMcpServer({ allowedRoots: [cwd] });
    const client2 = new Client({ name: "scoped-client", version: "1.0.0" });
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    await Promise.all([scopedServer.connect(st2), client2.connect(ct2)]);
    try {
      const blockedCmd = await client2.callTool({
        name: "pulse_run",
        arguments: {
          repo: cwd,
          jobs: ["unit"],
          max_attempts: 2,
          agent: "custom",
          agent_cmd: "/bin/sh -c true",
        },
      });
      expect(blockedCmd.isError).toBe(true);
      expect((blockedCmd.content as Array<{ text: string }>)[0]?.text).toContain(
        "--allow-agent-cmd",
      );
    } finally {
      await client2.close();
      await shutdownPulseMcpServer(scopedServer);
    }
  });

  it("exercises all MCP tools, resource, custom agent repair, and clean shutdown lock release", async () => {
    const server = createPulseMcpServer({ allowedRoots: [cwd], allowAgentCmd: true });
    const client = new Client({ name: "mock-coding-agent", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).toHaveLength(13);
      expect(names).toEqual(
        expect.arrayContaining([
          "pulse_doctor",
          "pulse_list_agents",
          "pulse_list_jobs",
          "pulse_dry_run",
          "pulse_run",
          "pulse_generate",
          "pulse_history",
          "pulse_pr_status",
          "pulse_task",
          "pulse_gate_decide",
          "pulse_gate_policy_chain",
          "pulse_gate_health",
          "pulse_gate_setup",
        ]),
      );
      // EN7: Every tool exposes annotations
      for (const tool of tools.tools) {
        expect(tool.annotations).toBeDefined();
      }
      const dryRunRes = await client.callTool({ name: "pulse_dry_run", arguments: { repo: cwd } });
      expect(dryRunRes.isError).toBe(false);
      expect(dryRunRes.structuredContent).toMatchObject({ mode: "dry_run", runnable_count: 1 });

      const genRes = await client.callTool({ name: "pulse_generate", arguments: { repo: cwd } });
      expect(genRes.isError).toBe(false);
      expect(genRes.structuredContent).toMatchObject({ mode: "dry_run", ciPlatform: "github" });

      // Read self-contained skill resource
      const skillRes = await client.readResource({ uri: "pulse://skill" });
      const firstSkill = skillRes.contents[0];
      const skillText = firstSkill && "text" in firstSkill ? firstSkill.text : "";
      expect(skillText).toBe(readFileSync(resolve("skills/pulse/SKILL.md"), "utf8"));
      expect(skillText).toContain("pulse mcp");
      expect(skillText).not.toContain("../../vendor/");

      // 1. pulse_doctor
      await checkDoctorAgentDiscovery(client, cwd);

      // 2. pulse_list_agents
      const agentsRes = await client.callTool({
        name: "pulse_list_agents",
        arguments: { repo: cwd },
      });
      expect(agentsRes.isError).toBe(false);
      const agentsJson = JSON.parse(
        (agentsRes.content as Array<{ text: string }>)[0]?.text ?? "{}",
      );
      expect(agentsJson.agents.map((a: { name: string }) => a.name)).toContain("opencode");

      // 3. pulse_list_jobs (preserves unsupported skipped job without throwing)
      const listed = await client.callTool({
        name: "pulse_list_jobs",
        arguments: { repo: cwd },
      });
      expect(listed.isError).toBe(false);
      const listedJson = JSON.parse((listed.content as Array<{ text: string }>)[0]?.text ?? "{}");
      expect(listedJson.runnable_count).toBe(1);
      expect(listedJson.skipped_count).toBe(1);

      // 4. pulse_gate_decide (both pass and fail)
      const exampleEvidence = JSON.parse(readFileSync(EXAMPLE_GATE, "utf8"));
      const gateRes = await client.callTool({
        name: "pulse_gate_decide",
        arguments: { evidence: exampleEvidence },
      });
      expect(gateRes.isError).toBe(false);
      const gateJson = GateVerdictOutputSchema.parse(
        JSON.parse((gateRes.content as Array<{ text: string }>)[0]?.text ?? "{}"),
      );
      expect(gateJson.may_land).toBe(true);

      // 5. pulse_gate_policy_chain
      const chainRes = await client.callTool({
        name: "pulse_gate_policy_chain",
        arguments: { root: cwd, paths: ["target.txt"] },
      });
      expect(chainRes.isError).toBe(false);
      const chainJson = JSON.parse((chainRes.content as Array<{ text: string }>)[0]?.text ?? "{}");
      expect(chainJson.paths["target.txt"]).toEqual(["POLICY.md"]);

      // 6. pulse_gate_health & 7. pulse_gate_setup
      const healthRes = await client.callTool({
        name: "pulse_gate_health",
        arguments: { repo: cwd, branch: "main", since: "2020-01-01T00:00:00Z" },
      });
      const healthJson = JSON.parse(
        (healthRes.content as Array<{ text: string }>)[0]?.text ?? "{}",
      );
      expect(typeof healthJson.merged).toBe("number");

      const setupRes = await client.callTool({
        name: "pulse_gate_setup",
        arguments: { repo: cwd, ref: "main" },
      });
      const setupJson = JSON.parse((setupRes.content as Array<{ text: string }>)[0]?.text ?? "{}");
      expect(setupJson.ready).toBe(false);

      // 8. pulse_pr_status (validates input error cleanly through observe() without crashing)
      const prBadRes = await client.callTool({
        name: "pulse_pr_status",
        arguments: { repository: "invalid-repo-format", pr: 1 },
      });
      expect(prBadRes.isError).toBe(true);
      const prBadText = (prBadRes.content as Array<{ text: string }>)[0]?.text ?? "";
      expect(prBadText).toContain("Invalid repository or pull request number");

      // 9. pulse_run repair via brand-new mock CLI agent
      const mockAgent = join(cwd, "brand-new-agent");
      writeFileSync(mockAgent, "#!/bin/sh\necho green > target.txt\n", { mode: 0o700 });
      const runRes = await client.callTool({
        name: "pulse_run",
        arguments: {
          repo: cwd,
          jobs: ["unit"],
          max_attempts: 2,
          agent: "custom",
          agent_cmd: `${mockAgent} {prompt}`,
        },
      });
      expect(runRes.isError).toBe(false);
      const runJson = JSON.parse((runRes.content as Array<{ text: string }>)[0]?.text ?? "{}");
      expect(runJson.overall_status).toBe("passed");
      expect(runJson.jobs[0].files_modified).toBe(true);
      expect(readFileSync(join(cwd, "target.txt"), "utf8")).toBe("green\n");

      // 10. pulse_history confirms run was persisted
      const histRes = await client.callTool({
        name: "pulse_history",
        arguments: { repo: cwd, limit: 5 },
      });
      expect(histRes.isError).toBe(false);
      const histJson = HistoryOutputSchema.parse(
        JSON.parse((histRes.content as Array<{ text: string }>)[0]?.text ?? "{}"),
      );
      expect(histJson.ongoing.length + histJson.finalized.length).toBeGreaterThan(0);

      // Shutdown aborts active run and releases .pulse/.pulse.lock (R39)
      writeFileSync(
        join(cwd, ".github/workflows/slow.yml"),
        "jobs:\n  slow:\n    steps:\n      - run: sleep 10\n",
      );
      const slowCall = client
        .callTool({
          name: "pulse_run",
          arguments: { repo: cwd, jobs: ["slow"], max_attempts: 1 },
        })
        .catch(() => null);
      // Wait briefly for lock acquisition inside .pulse/
      const lockInStateDir = join(cwd, ".pulse", ".pulse.lock");
      const deadline = performance.now() + 2000;
      while (!existsSync(lockInStateDir) && performance.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(existsSync(lockInStateDir)).toBe(true);
      expect(existsSync(join(cwd, ".pulse.lock"))).toBe(false);
      await shutdownPulseMcpServer(server);
      await slowCall;
      expect(existsSync(lockInStateDir)).toBe(false);
    } finally {
      await client.close().catch(() => {});
      await shutdownPulseMcpServer(server);
    }
  });

  it("handles missing contained outcomes ledger, untrusted doctor agents, and full child teardown on MCP shutdown", async () => {
    const customBin = join(cwd, "repo-custom-agent");
    writeFileSync(customBin, "#!/bin/sh\necho ok\n", { mode: 0o700 });
    writeFileSync(
      join(cwd, ".pulse.yml"),
      `agent: repo-custom\nagents:\n  repo-custom:\n    binary: "${customBin}"\n    fix_args: ["{prompt}"]\n`,
    );

    const server = createPulseMcpServer({ allowedRoots: [cwd] });
    const client = new Client({ name: "security-check", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // S5: untrusted pulse_doctor omits repo-defined agents
      const docRes = await client.callTool({ name: "pulse_doctor", arguments: { repo: cwd } });
      const docJson = JSON.parse((docRes.content as Array<{ text: string }>)[0]?.text ?? "{}");
      expect(docJson.agents.configured).not.toContain("repo-custom");
      expect(docJson.agents.available).not.toContain("repo-custom");

      // S4: missing contained outcomes ledger returns tripwire report instead of ENOENT
      const healthMissing = await client.callTool({
        name: "pulse_gate_health",
        arguments: {
          repo: cwd,
          branch: "main",
          since: "2020-01-01",
          outcomes: "policy/outcomes.jsonl",
        },
      });
      expect(healthMissing.isError).toBe(true);
      const healthMissingJson = JSON.parse(
        (healthMissing.content as Array<{ text: string }>)[0]?.text ?? "{}",
      );
      expect(healthMissingJson.tripwire).toBe(true);
      expect(healthMissingJson.reasons.join("\n")).toContain("outcomes ledger");
      expect(healthMissingJson.reasons.join("\n")).toContain("not found");

      // S4 escape guard: nonexistent outcomes outside repo still rejected
      const outsideBase = mkdtempSync(join(tmpdir(), "pulse-mcp-outside-"));
      try {
        symlinkSync(outsideBase, join(cwd, "outlink"));
        const escaped1 = await client.callTool({
          name: "pulse_gate_health",
          arguments: { repo: cwd, outcomes: "../outside.jsonl" },
        });
        expect(escaped1.isError).toBe(true);
        expect((escaped1.content as Array<{ text: string }>)[0]?.text ?? "").toContain("escapes");

        const escaped2 = await client.callTool({
          name: "pulse_gate_health",
          arguments: { repo: cwd, outcomes: "outlink/missing.jsonl" },
        });
        expect(escaped2.isError).toBe(true);
        expect((escaped2.content as Array<{ text: string }>)[0]?.text ?? "").toContain("escapes");
      } finally {
        rmSync(outsideBase, { recursive: true, force: true });
      }

      // S3: shutdown aborts and awaits in-flight pulse_doctor + SIGTERM-ignoring pulse_gate_policy_chain
      const fakeBinDir = mkdtempSync(join(tmpdir(), "pulse-mcp-git-"));
      const docPidFile = join(fakeBinDir, "doc.pid");
      const gatePidFile = join(fakeBinDir, "gate.pid");
      const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
      const origPath = process.env.PATH ?? "";
      try {
        const fakeGit = join(fakeBinDir, "git");
        writeFileSync(
          fakeGit,
          `#!/bin/sh
case "$*" in
  *--show-toplevel*)
    echo $$ > "${docPidFile}"
    exec sleep 30
    ;;
  *ls-tree*)
    trap "" TERM
    echo $$ > "${gatePidFile}"
    sleep 30
    ;;
esac
exec "${realGit}" "$@"
`,
        );
        chmodSync(fakeGit, 0o755);
        process.env.PATH = `${fakeBinDir}:${origPath}`;

        const inFlightDoc = client
          .callTool({ name: "pulse_doctor", arguments: { repo: cwd } })
          .catch(() => null);
        const inFlightGate = client
          .callTool({
            name: "pulse_gate_policy_chain",
            arguments: { root: cwd, paths: ["target.txt"], ref: "HEAD" },
          })
          .catch(() => null);

        const waitDeadline = performance.now() + 3000;
        while (
          (!existsSync(docPidFile) || !existsSync(gatePidFile)) &&
          performance.now() < waitDeadline
        ) {
          await new Promise((r) => setTimeout(r, 25));
        }
        const docPid = Number(readFileSync(docPidFile, "utf8").trim());
        const gatePid = Number(readFileSync(gatePidFile, "utf8").trim());
        expect(docPid).toBeGreaterThan(1);
        expect(gatePid).toBeGreaterThan(1);

        await shutdownPulseMcpServer(server);
        await Promise.allSettled([inFlightDoc, inFlightGate]);

        expect(() => process.kill(docPid, 0)).toThrow(/ESRCH/);
        expect(() => process.kill(gatePid, 0)).toThrow(/ESRCH/);
      } finally {
        process.env.PATH = origPath;
        rmSync(fakeBinDir, { recursive: true, force: true });
      }
    } finally {
      await client.close().catch(() => {});
      await shutdownPulseMcpServer(server);
    }
  });

  it("emits SIGTERM exit_code 143 in NDJSON run_aborted matching process exit code", async () => {
    writeFileSync(
      join(cwd, ".github/workflows/sigterm.yml"),
      "jobs:\n  hang:\n    steps:\n      - run: sleep 30\n",
    );
    const child = spawn(
      process.execPath,
      [CLI, "run", "--repo", cwd, "--jobs", "hang", "--max-attempts", "1", "--output", "ndjson"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let sentTerm = false;
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (!sentTerm && stdout.includes('"type":"job_start"')) {
        sentTerm = true;
        child.kill("SIGTERM");
      }
    });
    const code = await new Promise<number | null>((res) => child.once("close", res));
    expect(code).toBe(143);
    const events = stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => RunEventSchema.parse(JSON.parse(line)));
    const aborted = events.find((e) => e.type === "run_aborted");
    expect(aborted).toBeDefined();
    if (aborted && aborted.type === "run_aborted") {
      expect(aborted.exit_code).toBe(143);
    }
  });

  it("supports async pulse_run task handles with status, result, and hard process cancellation via pulse_task", async () => {
    const server = createPulseMcpServer({ allowedRoots: [cwd], allowAgentCmd: true });
    const client = new Client({ name: "async-task-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const mockAgent = join(cwd, "async-agent");
      writeFileSync(mockAgent, "#!/bin/sh\necho green > target.txt\n", { mode: 0o700 });
      const launched = await client.callTool({
        name: "pulse_run",
        arguments: {
          repo: cwd,
          jobs: ["unit"],
          max_attempts: 2,
          agent: "custom",
          agent_cmd: `${mockAgent} {prompt}`,
          async: true,
        },
      });
      expect(launched.isError).toBe(false);
      const handle = launched.structuredContent as { task_id: string; status: string };
      expect(handle.status).toBe("working");
      expect(handle.task_id).toBeTruthy();

      const deadline = performance.now() + 5000;
      let status = "working";
      while (status === "working" && performance.now() < deadline) {
        const check = await client.callTool({
          name: "pulse_task",
          arguments: { action: "status", task_id: handle.task_id },
        });
        status = (check.structuredContent as { status: string }).status;
        if (status === "working") await new Promise((r) => setTimeout(r, 25));
      }
      expect(status).toBe("completed");
      const finalRes = await client.callTool({
        name: "pulse_task",
        arguments: { action: "result", task_id: handle.task_id },
      });
      expect(finalRes.isError).toBe(false);
      expect(finalRes.structuredContent).toMatchObject({ overall_status: "passed" });

      // Launch a hanging async job and prove pulse_task cancel kills the child process group
      const pidFile = join(cwd, "async-slow.pid");
      writeFileSync(
        join(cwd, ".github/workflows/async-slow.yml"),
        `jobs:\n  hang:\n    steps:\n      - run: echo $$ > "${pidFile}" && sleep 30\n`,
      );
      const slowLaunch = await client.callTool({
        name: "pulse_run",
        arguments: { repo: cwd, jobs: ["hang"], max_attempts: 1, async: true },
      });
      const slowId = (slowLaunch.structuredContent as { task_id: string }).task_id;
      const pidDeadline = performance.now() + 3000;
      while (!existsSync(pidFile) && performance.now() < pidDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const childPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(childPid).toBeGreaterThan(1);

      const listRes = await client.callTool({
        name: "pulse_task",
        arguments: { action: "list" },
      });
      expect(
        (listRes.structuredContent as { tasks: Array<{ task_id: string; status: string }> }).tasks,
      ).toEqual(
        expect.arrayContaining([expect.objectContaining({ task_id: slowId, status: "working" })]),
      );

      const cancelled = await client.callTool({
        name: "pulse_task",
        arguments: { action: "cancel", task_id: slowId },
      });
      expect(cancelled.structuredContent).toMatchObject({ task_id: slowId, status: "cancelled" });
      // S4: cancel awaits teardown so the lock is released and process group is dead before returning
      expect(existsSync(join(cwd, ".pulse", ".pulse.lock"))).toBe(false);
      expect(() => process.kill(childPid, 0)).toThrow(/ESRCH/);

      // S4: pulse_task is not marked read-only and active async tasks are capped at MAX_TASKS (64)
      const toolDefs = await client.listTools();
      const taskTool = toolDefs.tools.find((t) => t.name === "pulse_task");
      expect(taskTool?.annotations?.readOnlyHint).toBe(false);

      const spawns = Array.from({ length: 66 }, () =>
        client.callTool({
          name: "pulse_run",
          arguments: { repo: cwd, jobs: ["hang"], max_attempts: 1, async: true },
        }),
      );
      const outcomes = await Promise.all(spawns);
      const okTasks = outcomes.filter((r) => !r.isError);
      const rejectedTasks = outcomes.filter((r) => r.isError);
      expect(okTasks.length).toBeLessThanOrEqual(64);
      expect(rejectedTasks.length).toBeGreaterThanOrEqual(2);
      expect(
        (rejectedTasks[0]?.content as Array<{ text: string }> | undefined)?.[0]?.text ?? "",
      ).toContain("Maximum concurrent async tasks");
    } finally {
      await client.close().catch(() => {});
      await shutdownPulseMcpServer(server);
    }
  });

  it("rejects incompatible confinement flags with pulse mcp --engine (S7)", () => {
    for (const extra of [
      ["--root", cwd],
      ["--allow-any-root"],
      ["--allow-agent-cmd"],
      ["--trust-repo-agents"],
    ]) {
      const res = runCli(["mcp", "--engine", ...extra]);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain("--engine cannot be combined");
    }
  });

  it("does not mutate dist/ when importing tsup.config.ts and keeps dead gitignore helper removed", async () => {
    const configMod = await import("../../tsup.config.js");
    expect(Array.isArray(configMod.default)).toBe(true);
    expect(existsSync(resolve("src/core/gitignore.ts"))).toBe(false);
  });
});
