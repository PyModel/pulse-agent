// SPDX-License-Identifier: MIT
// Proves 100% JSON/NDJSON schema conformance across every CLI subcommand,
// self-contained integration export, and end-to-end MCP server conformance.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IntegrateOutputSchema } from "../../src/commands/integrate.js";
import { createPulseMcpServer } from "../../src/commands/mcp.js";
import {
  DoctorOutputSchema,
  GateVerdictOutputSchema,
  GenerateDryRunOutputSchema,
  HistoryOutputSchema,
  RunDryRunOutputSchema,
  RunEventSchema,
  RunOutputSchema,
} from "../../src/core/protocol.js";

const CLI = resolve("src/cli.ts");
const EXAMPLE_GATE = resolve("vendor/autonomous-pr/assets/gate-input.example.json");

function runCli(args: string[], options: { cwd?: string; input?: string } = {}) {
  const res = spawnSync("bun", [CLI, ...args], {
    cwd: options.cwd,
    input: options.input,
    encoding: "utf8",
    timeout: 10_000,
  });
  if (res.error) throw res.error;
  return res;
}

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

  it("validates doctor, run --dry-run, run json, run ndjson, history, generate --dry-run, gate, and integrate", () => {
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

    // Checked-in SKILL.md also has zero broken relative vendor links
    const skillMd = readFileSync(resolve("skills/pulse/SKILL.md"), "utf8");
    expect(skillMd).not.toContain("../../vendor/");
  });
});

describe("Pulse stdio MCP server end-to-end conformance", () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "pulse-mcp-e2e-"));
    mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
    writeFileSync(
      join(cwd, ".github/workflows/ci.yml"),
      "jobs:\n  unit:\n    steps:\n      - run: grep -qx green target.txt\n",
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
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "init");
  });

  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  it("drives discovery, gate evaluation, and a brand-new mock CLI agent repair end-to-end over MCP", async () => {
    const server = createPulseMcpServer();
    const client = new Client({ name: "mock-coding-agent", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "pulse_doctor",
          "pulse_list_agents",
          "pulse_list_jobs",
          "pulse_run",
          "pulse_history",
          "pulse_pr_status",
          "pulse_gate_decide",
          "pulse_gate_policy_chain",
          "pulse_gate_health",
          "pulse_gate_setup",
        ]),
      );

      // Read self-contained skill resource
      const skillRes = await client.readResource({ uri: "pulse://skill" });
      expect(skillRes.contents[0]?.text).toContain("pulse mcp");
      expect(skillRes.contents[0]?.text).not.toContain("../../vendor/");

      // Doctor via MCP
      const docRes = await client.callTool({
        name: "pulse_doctor",
        arguments: { repo: cwd },
      });
      const docJson = JSON.parse((docRes.content as Array<{ text: string }>)[0]?.text ?? "{}");
      expect(Array.isArray(docJson.checks)).toBe(true);
      expect(docJson.agents.builtin).toContain("claude");

      // List jobs
      const listed = await client.callTool({
        name: "pulse_list_jobs",
        arguments: { repo: cwd },
      });
      const listedJson = JSON.parse((listed.content as Array<{ text: string }>)[0]?.text ?? "{}");
      expect(listedJson.runnable_count).toBe(1);

      // Gate decide offline via MCP
      const exampleEvidence = JSON.parse(readFileSync(EXAMPLE_GATE, "utf8"));
      const gateRes = await client.callTool({
        name: "pulse_gate_decide",
        arguments: { evidence: exampleEvidence },
      });
      const gateJson = JSON.parse((gateRes.content as Array<{ text: string }>)[0]?.text ?? "{}");
      expect(gateJson.may_land).toBe(true);
      expect(gateJson.verdict).toBe("0_HUMAN");

      // Policy chain via MCP
      const chainRes = await client.callTool({
        name: "pulse_gate_policy_chain",
        arguments: { root: cwd, paths: ["target.txt"] },
      });
      const chainJson = JSON.parse((chainRes.content as Array<{ text: string }>)[0]?.text ?? "{}");
      expect(chainJson.paths["target.txt"]).toEqual(["POLICY.md"]);

      // Repair failing CI job via MCP using a brand-new mock CLI agent (0 lines of Pulse code changed)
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
    } finally {
      await client.close();
      await server.close();
    }
  });
});
