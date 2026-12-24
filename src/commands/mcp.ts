// SPDX-License-Identifier: MIT
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { detectPlatform } from "../core/ci-detect.js";
import { parseCIConfig } from "../core/ci-parser.js";
import { ConfigError, loadConfig } from "../core/config.js";
import { applyFilter, previewFilter, requireSelection } from "../core/filter.js";
import {
  assertContainedRegularFile,
  isPathInsideRoot,
  resolveRealPathLexical,
} from "../core/fs-guard.js";
import { currentBranch } from "../core/git.js";
import { readHistory, recordRun } from "../core/history.js";
import { GateVerdictOutputSchema, PROTOCOL_SCHEMA_VERSION } from "../core/protocol.js";
import { Runner } from "../core/runner.js";
import { PulseLock } from "../core/watcher.js";
import {
  createDriver,
  isValidAgentName,
  listBuiltinAgents,
  listConfiguredAgents,
  resolveDriverSpec,
} from "../drivers/registry.js";
import { decide, healthAsync, policyChainAsync, setupAsync } from "../pr/gate-engine.js";
import { checkGate } from "../pr/gate.js";
import { observe } from "../pr/provider.js";
import { steward } from "../pr/steward.js";
import { redact, which } from "../util.js";
import { VERSION } from "../version.js";
import { inspectDoctor } from "./doctor.js";
import { buildSelfContainedSkill } from "./integrate.js";

export interface PulseMcpServerOptions {
  /** Allowed repository root prefixes. Defaults to `[process.cwd()]`; pass `null` to disable root restriction. */
  allowedRoots?: string[] | null;
  /** Allow callers to pass arbitrary `--agent-cmd` specifications to `pulse_run`. Defaults to `false`. */
  allowAgentCmd?: boolean;
  /** Allow executing custom agents declared inside repository `.pulse.yml`. Defaults to `false`. */
  trustRepoAgents?: boolean;
}

interface McpRuntimeState {
  allowedRoots: string[] | null;
  allowAgentCmd: boolean;
  trustRepoAgents: boolean;
  closing: boolean;
  activeControllers: Set<AbortController>;
  activeRuns: Set<Promise<unknown>>;
}

const SERVER_STATE = new WeakMap<McpServer, McpRuntimeState>();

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
  const raw = err instanceof Error ? err.message : String(err);
  return jsonResult(
    {
      status: "error",
      message: redact(raw),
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

function resolveAllowedRepoDir(rawRepo: string | undefined, state: McpRuntimeState): string {
  const candidate = resolve(rawRepo ?? ".");
  if (!existsSync(candidate) || !statSync(candidate).isDirectory()) {
    throw new Error(`Repository directory not found: ${candidate}`);
  }
  const real = realpathSync(candidate);
  if (state.allowedRoots !== null) {
    const allowed = state.allowedRoots.some((root) => isPathInsideRoot(root, real));
    if (!allowed) {
      throw new Error(
        `Repository path outside allowed MCP roots: ${real}. Restart 'pulse mcp' with --root <dir> to authorize it.`,
      );
    }
  }
  return real;
}

function resolveAllowedFile(
  rawFile: string,
  baseDir: string | null,
  state: McpRuntimeState,
): string {
  const target = baseDir && !isAbsolute(rawFile) ? resolve(baseDir, rawFile) : resolve(rawFile);
  if (baseDir) {
    return assertContainedRegularFile(baseDir, target);
  }
  if (!existsSync(target)) throw new Error(`File not found: ${target}`);
  const real = realpathSync(target);
  if (!statSync(real).isFile()) throw new Error(`Expected regular file: ${target}`);
  if (state.allowedRoots !== null) {
    const allowed = state.allowedRoots.some((root) => isPathInsideRoot(root, real));
    if (!allowed) {
      throw new Error(`File path outside allowed MCP roots: ${real}`);
    }
  }
  return real;
}

function resolveAllowedOptionalFile(
  rawFile: string,
  baseDir: string,
  state: McpRuntimeState,
): string {
  const realBase = realpathSync(baseDir);
  const resolved = resolveRealPathLexical(realBase, rawFile);
  if (!isPathInsideRoot(realBase, resolved)) {
    throw new Error(`Path escapes repository root: ${rawFile}`);
  }
  if (state.allowedRoots !== null) {
    const allowed = state.allowedRoots.some((root) => isPathInsideRoot(root, resolved));
    if (!allowed) {
      throw new Error(`File path outside allowed MCP roots: ${resolved}`);
    }
  }
  const st = lstatSync(resolved, { throwIfNoEntry: false });
  if (st) {
    return assertContainedRegularFile(realBase, resolved);
  }
  return resolved;
}

type ToolResponse = ReturnType<typeof jsonResult>;

async function trackMcpTask(
  state: McpRuntimeState,
  extraSignal: AbortSignal | undefined,
  work: (signal: AbortSignal, controller: AbortController) => Promise<ToolResponse>,
): Promise<ToolResponse> {
  if (state.closing) return errorResult(new Error("MCP server shutting down"));
  const controller = new AbortController();
  state.activeControllers.add(controller);
  const signal = extraSignal
    ? AbortSignal.any([extraSignal, controller.signal])
    : controller.signal;
  const taskPromise = (async () => {
    try {
      if (signal.aborted) return errorResult(new Error("Request aborted"));
      return await work(signal, controller);
    } catch (err) {
      return errorResult(err);
    } finally {
      state.activeControllers.delete(controller);
    }
  })();
  state.activeRuns.add(taskPromise);
  try {
    return await taskPromise;
  } finally {
    state.activeRuns.delete(taskPromise);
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

async function runMcpLocalCi(
  params: McpRunParams,
  state: McpRuntimeState,
  extraSignal?: AbortSignal,
) {
  return trackMcpTask(state, extraSignal, async (signal, controller) => {
    let lock: PulseLock | null = null;
    try {
      const repoRoot = resolveAllowedRepoDir(params.repo, state);
      if (params.agent_cmd && !state.allowAgentCmd) {
        throw new Error(
          "agent_cmd is disabled in MCP server by default; start 'pulse mcp --allow-agent-cmd' to enable it",
        );
      }
      if (params.agent && !isValidAgentName(params.agent)) {
        throw new Error(`Invalid agent name: ${params.agent}`);
      }
      const config = loadOptionalConfig(repoRoot);
      const configAgent =
        config?.agent && (state.trustRepoAgents || listBuiltinAgents().includes(config.agent))
          ? config.agent
          : undefined;
      const agentName = params.agent || (params.agent_cmd ? "custom" : configAgent || "claude");
      const driver = createDriver(agentName, config, params.agent_cmd, {
        trustRepoAgents: state.trustRepoAgents,
      });
      if (!driver) {
        const valid = state.trustRepoAgents ? listConfiguredAgents(config) : listBuiltinAgents();
        throw new Error(`Unknown or untrusted agent '${agentName}'. Valid: ${valid.join(", ")}`);
      }
      const platform = detectPlatform(repoRoot);
      const selected = applyFilter(parseCIConfig(repoRoot, platform), {
        only: params.jobs,
        exclude: config?.jobs?.exclude ?? null,
      });
      requireSelection(selected, params.jobs);
      if (signal.aborted) return errorResult(new Error("Run aborted"));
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
      if (signal.aborted) {
        return errorResult(new Error("Run aborted"));
      }
      lock.assertHeld();
      recordRun(report, {
        repoRoot,
        agent: driver.name,
        snap: { branch: currentBranch(repoRoot) },
        commitSha: null,
      });
      return jsonResult(
        {
          ...report.toDict(),
          delivery: {
            sha: null,
            pushed: false,
            reason: report.overallStatus === "passed" ? "ok" : "run_failed",
          },
        },
        report.overallStatus !== "passed",
      );
    } finally {
      lock?.release();
    }
  });
}

export async function shutdownPulseMcpServer(server: McpServer): Promise<void> {
  const state = SERVER_STATE.get(server);
  if (state) {
    state.closing = true;
    for (const controller of state.activeControllers) {
      controller.abort(new Error("MCP server shutting down"));
    }
    while (state.activeRuns.size > 0) {
      await Promise.allSettled([...state.activeRuns]);
    }
  }
  await server.close();
  if (state) {
    for (const controller of state.activeControllers) {
      controller.abort(new Error("MCP server shutting down"));
    }
    while (state.activeRuns.size > 0) {
      await Promise.allSettled([...state.activeRuns]);
    }
  }
}

export function createPulseMcpServer(options: PulseMcpServerOptions = {}): McpServer {
  const resolvedRoots =
    options.allowedRoots === null
      ? null
      : (options.allowedRoots ?? [process.cwd()]).map((r) => {
          const abs = resolve(r);
          return existsSync(abs) ? realpathSync(abs) : abs;
        });

  const state: McpRuntimeState = {
    allowedRoots: resolvedRoots,
    allowAgentCmd: options.allowAgentCmd === true,
    trustRepoAgents: options.trustRepoAgents === true,
    closing: false,
    activeControllers: new Set(),
    activeRuns: new Set(),
  };

  const server = new McpServer({
    name: "pulse-agent",
    version: VERSION,
  });
  SERVER_STATE.set(server, state);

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
    async ({ repo }, extra) =>
      trackMcpTask(state, extra.signal, async (signal) => {
        const repoRoot = resolveAllowedRepoDir(repo, state);
        const report = await inspectDoctor(repoRoot, {
          trustRepoAgents: state.trustRepoAgents,
          signal,
        });
        return jsonResult(report, !report.ok);
      }),
  );

  server.tool(
    "pulse_list_agents",
    "List built-in and configured CLI coding agent drivers and check which binaries are available on PATH",
    {
      repo: z.string().optional().describe("Repository root path (defaults to cwd)"),
    },
    async ({ repo }) => {
      try {
        const repoRoot = resolveAllowedRepoDir(repo, state);
        const config = loadOptionalConfig(repoRoot);
        const builtin = listBuiltinAgents();
        const configured = state.trustRepoAgents ? listConfiguredAgents(config) : builtin;
        const agents = configured.map((name) => {
          const spec = resolveDriverSpec(name, config, undefined, {
            trustRepoAgents: state.trustRepoAgents,
          });
          return {
            name,
            builtin: builtin.includes(name),
            binary: spec?.binary ?? null,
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
    "Inspect CI configuration and list runnable vs skipped local CI jobs (read-only)",
    {
      repo: z.string().optional().describe("Repository root path (defaults to cwd)"),
      jobs: z.array(z.string()).optional().describe("Optional allowlist of job selectors"),
    },
    async ({ repo, jobs: allowlist }) => {
      try {
        const repoRoot = resolveAllowedRepoDir(repo, state);
        const config = loadOptionalConfig(repoRoot);
        const platform = detectPlatform(repoRoot);
        const parsed = parseCIConfig(repoRoot, platform);
        const filtered = previewFilter(parsed, {
          only: allowlist ?? config?.jobs?.include ?? null,
          exclude: config?.jobs?.exclude ?? null,
        });
        return jsonResult({
          platform,
          runnable_count: filtered.filter((j) => !j.skipReason).length,
          skipped_count: filtered.filter((j) => j.skipReason).length,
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
    "Run local CI jobs (verification-only by default with max_attempts=1; optional repair loop via built-in preset)",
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
      agent: z.string().optional().describe("Agent preset name"),
      agent_cmd: z
        .string()
        .optional()
        .describe("Inline CLI command template or JSON spec (requires --allow-agent-cmd)"),
      fail_fast: z.boolean().optional().describe("Cancel remaining jobs on first failure"),
    },
    async (params, extra) => runMcpLocalCi(params, state, extra.signal),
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
        const repoRoot = resolveAllowedRepoDir(repo, state);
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
    async ({ repository, pr, wait_seconds, gate_path }, extra) =>
      trackMcpTask(state, extra.signal, async (signal) => {
        const resolvedGatePath = gate_path ? resolveAllowedFile(gate_path, null, state) : undefined;
        const result = await steward(
          {
            observe: (s) => observe(repository, pr, s),
            gate: resolvedGatePath
              ? (head, s) => checkGate({ repo: repository, pr }, head, resolvedGatePath, s)
              : undefined,
          },
          wait_seconds ?? 0,
          signal,
        );
        return jsonResult({ repo: repository, pr, ...result }, result.status !== "ready");
      }),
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
        const validated = GateVerdictOutputSchema.parse({
          schema_version: PROTOCOL_SCHEMA_VERSION,
          ...verdict,
        });
        return jsonResult(validated, !verdict.may_land);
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
    async ({ root, paths, ref }, extra) =>
      trackMcpTask(state, extra.signal, async (signal) => {
        const repoRoot = resolveAllowedRepoDir(root, state);
        return jsonResult(await policyChainAsync(repoRoot, paths, ref ?? null, signal));
      }),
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
    async (args, extra) =>
      trackMcpTask(state, extra.signal, async (signal) => {
        const repoRoot = resolveAllowedRepoDir(args.repo, state);
        let outcomes = args.outcomes;
        if (outcomes && !args.ref) {
          outcomes = resolveAllowedOptionalFile(outcomes, repoRoot, state);
        }
        const report = await healthAsync(
          {
            repo: repoRoot,
            branch: args.branch ?? "main",
            since: args.since ?? "30 days ago",
            until: args.until,
            outcomes,
            maxPer1000: args.max_per_1000,
            minMerges: args.min_merges ?? 1,
            ref: args.ref,
          },
          signal,
        );
        return jsonResult(report, report.tripwire);
      }),
  );

  server.tool(
    "pulse_gate_setup",
    "Inspect what a repository still needs before zero-human landing",
    {
      repo: z.string().optional().describe("Repository directory"),
      ref: z.string().optional().describe("Target ref (default origin/main)"),
      since: z.string().optional().describe("Lookback window (default 30 days ago)"),
    },
    async ({ repo, ref, since }, extra) =>
      trackMcpTask(state, extra.signal, async (signal) => {
        const repoRoot = resolveAllowedRepoDir(repo, state);
        const report = await setupAsync(
          repoRoot,
          ref ?? "origin/main",
          since ?? "30 days ago",
          signal,
        );
        return jsonResult(report, !report.ready);
      }),
  );

  return server;
}

export async function runMcpCommand(options: PulseMcpServerOptions = {}): Promise<number> {
  const server = createPulseMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  await new Promise<void>((resolveDone) => {
    let closing = false;
    const close = () => {
      if (closing) return;
      closing = true;
      process.off("SIGINT", close);
      process.off("SIGTERM", close);
      process.off("SIGHUP", close);
      process.stdin.off("end", close);
      void shutdownPulseMcpServer(server).finally(resolveDone);
    };
    process.once("SIGINT", close);
    process.once("SIGTERM", close);
    process.once("SIGHUP", close);
    process.stdin.once("end", close);
  });
  return 0;
}
