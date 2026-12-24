// SPDX-License-Identifier: MIT
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { detectPlatform } from "../core/ci-detect.js";
import { parseCIConfig } from "../core/ci-parser.js";
import { ConfigError, loadConfig } from "../core/config.js";
import { applyFilter, requireSelection } from "../core/filter.js";
import { currentBranch } from "../core/git.js";
import { readHistory, recordRun } from "../core/history.js";
import { PROTOCOL_SCHEMA_VERSION } from "../core/protocol.js";
import { Runner } from "../core/runner.js";
import { PulseLock } from "../core/watcher.js";
import {
  createDriver,
  listBuiltinAgents,
  listConfiguredAgents,
  resolveDriverSpec,
} from "../drivers/registry.js";
import { decide, health, policyChain, setup } from "../pr/gate-engine.js";
import { checkGate } from "../pr/gate.js";
import { observe } from "../pr/provider.js";
import { steward } from "../pr/steward.js";
import { which } from "../util.js";
import { VERSION } from "../version.js";
import { inspectDoctor } from "./doctor.js";
import { buildSelfContainedSkill } from "./integrate.js";

function jsonResult(data: unknown, isError = false) {
  return {
    isError,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          typeof data === "object" && data !== null && !Array.isArray(data)
            ? { schema_version: PROTOCOL_SCHEMA_VERSION, ...data }
            : { schema_version: PROTOCOL_SCHEMA_VERSION, result: data },
          null,
          2,
        ),
      },
    ],
  };
}

function errorResult(err: unknown) {
  return jsonResult(
    {
      status: "error",
      message: err instanceof Error ? err.message : String(err),
    },
    true,
  );
}

function loadOptionalConfig(repoRoot: string) {
  try {
    return loadConfig(repoRoot);
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    return null;
  }
}

interface McpRunParams {
  repo?: string;
  jobs: string[];
  max_attempts?: number;
  agent?: string;
  agent_cmd?: string;
  fail_fast?: boolean;
}

async function runMcpLocalCi(params: McpRunParams, extraSignal?: AbortSignal) {
  const repoRoot = resolve(params.repo ?? ".");
  if (!existsSync(repoRoot)) return errorResult(new Error(`Repo not found: ${repoRoot}`));
  let lock: PulseLock | null = null;
  try {
    const config = loadOptionalConfig(repoRoot);
    const agentName = params.agent || config?.agent || (params.agent_cmd ? "custom" : "claude");
    const driver = createDriver(agentName, config, params.agent_cmd);
    if (!driver) {
      throw new Error(
        `Unknown agent '${agentName}'. Valid: ${listConfiguredAgents(config).join(", ")} or pass agent_cmd`,
      );
    }
    const platform = detectPlatform(repoRoot);
    const selected = applyFilter(parseCIConfig(repoRoot, platform), {
      only: params.jobs,
      exclude: config?.jobs?.exclude ?? null,
    });
    requireSelection(selected, params.jobs);
    const controller = new AbortController();
    const signal = extraSignal
      ? AbortSignal.any([extraSignal, controller.signal])
      : controller.signal;
    lock = new PulseLock(repoRoot, {
      registerSignals: false,
      onError: (err) => controller.abort(err),
    });
    lock.acquire();
    const runner = new Runner(repoRoot, driver, {
      maxAttempts: params.max_attempts ?? 1,
      failFast: params.fail_fast ?? false,
    });
    const report = await runner.run(selected, false, signal);
    lock.assertHeld();
    recordRun(report, {
      repoRoot,
      agent: agentName,
      snap: { branch: currentBranch(repoRoot) },
      commitSha: null,
    });
    return jsonResult(
      {
        ...report.toDict(),
        delivery: { sha: null, pushed: false, reason: "ok" },
      },
      report.overallStatus !== "passed",
    );
  } catch (err) {
    return errorResult(err);
  } finally {
    lock?.release();
  }
}

export function createPulseMcpServer(): McpServer {
  const server = new McpServer({
    name: "pulse-agent",
    version: VERSION,
  });

  server.resource("pulse-skill", "pulse://skill", async (uri) => ({
    contents: [
      {
        uri: uri.href,
        mimeType: "text/markdown",
        text: buildSelfContainedSkill("pulse"),
      },
    ],
  }));

  server.tool(
    "pulse_doctor",
    "Run environment diagnostics (runtime, git worktree, CI config, parseable jobs, write permissions, and available agent CLIs)",
    {
      repo: z.string().optional().describe("Repository root path (defaults to cwd)"),
    },
    async ({ repo }) => {
      try {
        const repoRoot = resolve(repo ?? ".");
        if (!existsSync(repoRoot)) throw new Error(`Repository path not found: ${repoRoot}`);
        const report = await inspectDoctor(repoRoot);
        return jsonResult(report, !report.ok);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    "pulse_list_agents",
    "List built-in and configured CLI coding agents and whether each binary is available in PATH",
    {
      repo: z.string().optional().describe("Repository root path (defaults to cwd)"),
    },
    async ({ repo }) => {
      try {
        const repoRoot = resolve(repo ?? ".");
        const config = existsSync(repoRoot) ? loadOptionalConfig(repoRoot) : null;
        const builtin = listBuiltinAgents();
        const configured = listConfiguredAgents(config);
        const agents = configured.map((name) => {
          const spec = resolveDriverSpec(name, config);
          return {
            name,
            binary: spec?.binary ?? name,
            builtin: builtin.includes(name),
            available: spec ? which(spec.binary) : false,
            prompt_mode: spec?.promptMode ?? "arg",
          };
        });
        return jsonResult({ agents });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    "pulse_list_jobs",
    "Discover and filter CI jobs for a repository without executing them",
    {
      repo: z.string().optional().describe("Repository root path (defaults to cwd)"),
      jobs: z.array(z.string()).optional().describe("Explicit job allowlist"),
    },
    async ({ repo, jobs: allowlist }) => {
      try {
        const repoRoot = resolve(repo ?? ".");
        if (!existsSync(repoRoot)) throw new Error(`Repository path not found: ${repoRoot}`);
        const config = loadOptionalConfig(repoRoot);
        const platform = detectPlatform(repoRoot);
        const parsed = parseCIConfig(repoRoot, platform);
        const filtered = applyFilter(parsed, {
          only: allowlist ?? config?.jobs?.include ?? null,
          exclude: config?.jobs?.exclude ?? null,
        });
        const runnable = filtered.filter((j) => !j.skipReason);
        return jsonResult({
          platform,
          runnable_count: runnable.length,
          skipped_count: filtered.length - runnable.length,
          jobs: filtered.map((j) => ({
            name: j.name,
            stage: j.stage,
            script: j.script,
            source_file: j.sourceFile,
            skip_reason: j.skipReason,
          })),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    "pulse_run",
    "Run local CI jobs (verification-only by default with max_attempts=1; optional repair loop via built-in preset, .pulse.yml agent, or agent_cmd)",
    {
      repo: z.string().optional().describe("Repository root path (defaults to cwd)"),
      jobs: z.array(z.string()).min(1).describe("Trusted CI job selectors to run"),
      max_attempts: z
        .number()
        .int()
        .positive()
        .max(10)
        .optional()
        .describe("1 for verify-only (default); >1 enables agent repair loop"),
      agent: z.string().optional().describe("Agent preset or .pulse.yml agent name"),
      agent_cmd: z.string().optional().describe("Inline CLI command template or JSON spec"),
      fail_fast: z.boolean().optional().describe("Cancel remaining jobs on first failure"),
    },
    async (params, extra) => runMcpLocalCi(params, extra.signal),
  );

  server.tool(
    "pulse_history",
    "Read compacted local CI verification history",
    {
      repo: z.string().optional().describe("Repository root path (defaults to cwd)"),
      job: z.string().optional().describe("Filter to a single job name"),
      limit: z.number().int().positive().max(500).optional().describe("Max finalized entries"),
    },
    async ({ repo, job, limit }) => {
      try {
        const repoRoot = resolve(repo ?? ".");
        if (!existsSync(repoRoot)) throw new Error(`Repo not found: ${repoRoot}`);
        return jsonResult(readHistory(repoRoot, { job, limit: limit ?? 50 }));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    "pulse_pr_status",
    "Read-only GitHub PR check and review readiness inspection with optional bounded wait and approval gate",
    {
      repository: z.string().describe("GitHub repository in owner/repo format"),
      pr: z.number().int().positive().describe("Pull request number"),
      wait_seconds: z
        .number()
        .int()
        .min(0)
        .max(86400)
        .optional()
        .describe("Bounded wait duration in seconds (default 0)"),
      gate_path: z.string().optional().describe("Trusted policy evidence JSON path"),
    },
    async ({ repository, pr, wait_seconds, gate_path }, extra) => {
      try {
        const signal = extra.signal ?? new AbortController().signal;
        const result = await steward(
          {
            observe: (s) => observe(repository, pr, s),
            gate: gate_path
              ? (head, s) => checkGate({ repo: repository, pr }, head, gate_path, s)
              : undefined,
          },
          wait_seconds ?? 0,
          signal,
        );
        return jsonResult({ repo: repository, pr, ...result }, result.status !== "ready");
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    "pulse_gate_decide",
    "Evaluate Autonomous PR approval gate evidence offline (pure TypeScript engine)",
    {
      evidence: z.record(z.string(), z.unknown()).describe("Gate evidence object"),
    },
    async ({ evidence }) => {
      try {
        const verdict = decide(evidence);
        return jsonResult(verdict, !verdict.may_land);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    "pulse_gate_policy_chain",
    "Resolve applicable POLICY.md files for a list of repository paths",
    {
      root: z.string().optional().describe("Repository root directory"),
      paths: z.array(z.string()).min(1).describe("Repository-relative paths"),
      ref: z.string().optional().describe("Optional git ref (e.g. origin/main)"),
    },
    async ({ root, paths, ref }) => {
      try {
        return jsonResult(policyChain(resolve(root ?? "."), paths, ref ?? null));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    "pulse_gate_health",
    "Compute revert rate and check the outcomes ledger tripwire for a repository branch or ref",
    {
      repo: z.string().optional().describe("Repository directory"),
      branch: z.string().optional().describe("Branch name (default main)"),
      ref: z.string().optional().describe("Git ref to read history and ledger from"),
      since: z.string().optional().describe("Start timestamp or relative window"),
      until: z.string().optional().describe("End timestamp"),
      outcomes: z.string().optional().describe("Path to outcomes JSONL ledger"),
      max_per_1000: z.number().optional().describe("Maximum reverts per 1,000 merges"),
      min_merges: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Minimum merges before judging rate"),
    },
    async (args) => {
      try {
        return jsonResult(
          health({
            repo: resolve(args.repo ?? "."),
            branch: args.branch ?? "main",
            since: args.since ?? "30 days ago",
            until: args.until,
            outcomes: args.outcomes,
            maxPer1000: args.max_per_1000,
            minMerges: args.min_merges ?? 1,
            ref: args.ref,
          }),
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    "pulse_gate_setup",
    "Inspect what a repository still needs before zero-human landing",
    {
      repo: z.string().optional().describe("Repository directory"),
      ref: z.string().optional().describe("Target ref (default origin/main)"),
      since: z.string().optional().describe("Lookback window (default 30 days ago)"),
    },
    async ({ repo, ref, since }) => {
      try {
        const report = setup(resolve(repo ?? "."), ref ?? "origin/main", since ?? "30 days ago");
        return jsonResult(report, !report.ready);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}

export async function runMcpCommand(): Promise<number> {
  const server = createPulseMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  await new Promise<void>((resolveDone) => {
    const close = () => {
      void server.close().finally(resolveDone);
    };
    process.once("SIGINT", close);
    process.once("SIGTERM", close);
    process.stdin.once("end", close);
  });
  return 0;
}
