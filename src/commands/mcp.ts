// SPDX-License-Identifier: MIT
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { detectPlatform } from "../core/ci-detect.js";
import { parseCIConfig } from "../core/ci-parser.js";
import { ConfigError, loadConfig } from "../core/config.js";
import { applyFilter, loadCache, previewFilter, requireSelection } from "../core/filter.js";
import {
  assertContainedRegularFile,
  isPathInsideRoot,
  resolveRealPathLexical,
} from "../core/fs-guard.js";
import { currentBranch } from "../core/git.js";
import { readHistory, recordRun } from "../core/history.js";
import {
  GateVerdictOutputSchema,
  PROTOCOL_SCHEMA_VERSION,
  PrOutputSchema,
} from "../core/protocol.js";
import { Runner } from "../core/runner.js";
import { PulseLock } from "../core/watcher.js";
import {
  createDriver,
  isValidAgentName,
  listBuiltinAgents,
  listConfiguredAgents,
  resolveDriverSpec,
} from "../drivers/registry.js";
import { checkName, oid } from "../pr/evidence.js";
import { decide, healthAsync, policyChainAsync, setupAsync } from "../pr/gate-engine.js";
import { checkGate } from "../pr/gate.js";
import { observe } from "../pr/provider.js";
import { steward } from "../pr/steward.js";
import { redact, which } from "../util.js";
import { VERSION } from "../version.js";
import { inspectDoctor } from "./doctor.js";
import { generateCiConfig } from "./generate.js";
import { buildSelfContainedSkill } from "./integrate.js";

export interface PulseMcpServerOptions {
  /** Allowed repository root prefixes. Defaults to `[process.cwd()]`; pass `null` to disable root restriction. */
  allowedRoots?: string[] | null;
  /** Allow callers to pass arbitrary `--agent-cmd` specifications to `pulse_run` / `pulse_generate`. Defaults to `false`. */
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

const READ_ONLY_LOCAL = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const READ_ONLY_OPEN = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

const GENERATE_HINTS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;

const RUN_HINTS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
} as const;

const ROOT_DENIED_REPO_MSG =
  "Repository path outside allowed MCP roots. Restart 'pulse mcp' with --root <dir> to authorize it.";
const ROOT_DENIED_FILE_MSG =
  "File path outside allowed MCP roots. Restart 'pulse mcp' with --root <dir> to authorize it.";

function jsonResult(data: unknown, isError = false) {
  const structuredContent: Record<string, unknown> =
    typeof data === "object" && data !== null && !Array.isArray(data)
      ? { schema_version: PROTOCOL_SCHEMA_VERSION, ...(data as Record<string, unknown>) }
      : { schema_version: PROTOCOL_SCHEMA_VERSION, result: data };
  return {
    isError,
    structuredContent,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(structuredContent, null, 2),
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

function findMatchingRoot(candidate: string, state: McpRuntimeState): string | null {
  if (state.allowedRoots === null) return null;
  return state.allowedRoots.find((root) => isPathInsideRoot(root, candidate)) ?? null;
}

/**
 * R14: Check lexical containment against `allowedRoots` BEFORE probing the filesystem,
 * eliminating existence/type oracles and never leaking resolved out-of-root paths.
 */
function resolveAllowedRepoDir(rawRepo: string | undefined, state: McpRuntimeState): string {
  const input = rawRepo ?? ".";
  if (!input.trim() || input.includes("\0")) {
    throw new Error("Invalid repository path");
  }
  let lexical: string;
  try {
    lexical = resolveRealPathLexical(process.cwd(), input);
  } catch {
    throw new Error(state.allowedRoots !== null ? ROOT_DENIED_REPO_MSG : "Invalid repository path");
  }
  if (state.allowedRoots !== null && !findMatchingRoot(lexical, state)) {
    throw new Error(ROOT_DENIED_REPO_MSG);
  }
  const st = lstatSync(lexical, { throwIfNoEntry: false });
  if (!st || !statSync(lexical).isDirectory()) {
    throw new Error(`Repository directory not found: ${input}`);
  }
  const real = realpathSync(lexical);
  if (state.allowedRoots !== null && !findMatchingRoot(real, state)) {
    throw new Error(ROOT_DENIED_REPO_MSG);
  }
  return real;
}

function assertRootAllowed(candidate: string, state: McpRuntimeState, msg: string): string | null {
  if (state.allowedRoots === null) return null;
  const matched = findMatchingRoot(candidate, state);
  if (!matched) throw new Error(msg);
  return matched;
}

function resolveAllowedFile(
  rawFile: string,
  baseDir: string | null,
  state: McpRuntimeState,
): { filePath: string; root: string | null } {
  if (!rawFile.trim() || rawFile.includes("\0")) {
    throw new Error("Invalid file path");
  }
  const anchor = baseDir ? realpathSync(baseDir) : process.cwd();
  let lexical: string;
  try {
    lexical = resolveRealPathLexical(anchor, rawFile);
  } catch {
    throw new Error(state.allowedRoots !== null ? ROOT_DENIED_FILE_MSG : "Invalid file path");
  }
  if (baseDir && !isPathInsideRoot(anchor, lexical)) {
    throw new Error(`Path escapes repository root: ${rawFile}`);
  }
  assertRootAllowed(lexical, state, ROOT_DENIED_FILE_MSG);
  if (baseDir) {
    const filePath = assertContainedRegularFile(anchor, lexical);
    assertRootAllowed(filePath, state, ROOT_DENIED_FILE_MSG);
    return { filePath, root: anchor };
  }
  if (!existsSync(lexical)) throw new Error(`File not found: ${rawFile}`);
  const real = realpathSync(lexical);
  const matched = assertRootAllowed(real, state, ROOT_DENIED_FILE_MSG);
  if (!statSync(real).isFile()) throw new Error(`Expected regular file: ${rawFile}`);
  return { filePath: real, root: matched };
}

function resolveAllowedOptionalFile(
  rawFile: string,
  baseDir: string,
  state: McpRuntimeState,
): string {
  if (!rawFile.trim() || rawFile.includes("\0")) {
    throw new Error("Invalid file path");
  }
  const realBase = realpathSync(baseDir);
  const resolved = resolveRealPathLexical(realBase, rawFile);
  if (!isPathInsideRoot(realBase, resolved)) {
    throw new Error(`Path escapes repository root: ${rawFile}`);
  }
  if (state.allowedRoots !== null && !findMatchingRoot(resolved, state)) {
    throw new Error(ROOT_DENIED_FILE_MSG);
  }
  const st = lstatSync(resolved, { throwIfNoEntry: false });
  if (st) {
    const realFile = assertContainedRegularFile(realBase, resolved);
    if (state.allowedRoots !== null && !findMatchingRoot(realFile, state)) {
      throw new Error(ROOT_DENIED_FILE_MSG);
    }
    return realFile;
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

function resolveMcpRunDriver(params: McpRunParams, repoRoot: string, state: McpRuntimeState) {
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
  return { driver, config };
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
      const { driver, config } = resolveMcpRunDriver(params, repoRoot, state);
      const selected = applyFilter(parseCIConfig(repoRoot, detectPlatform(repoRoot)), {
        only: params.jobs,
        exclude: config?.jobs?.exclude ?? null,
      });
      requireSelection(selected, params.jobs);
      if (signal.aborted) return errorResult(new Error("Run aborted"));
      lock = new PulseLock(repoRoot, {
        inStateDir: true,
        registerSignals: false,
        onError: (err) => controller.abort(err),
      });
      lock.acquire();
      const runner = new Runner(repoRoot, driver, {
        maxAttempts: params.max_attempts ?? 1,
        failFast: params.fail_fast ?? false,
      });
      const report = await runner.run(selected, false, signal);
      if (signal.aborted) return errorResult(new Error("Run aborted"));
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

function resolveInitialRoots(allowedRoots: string[] | null | undefined): string[] | null {
  if (allowedRoots === null) return null;
  const rawRoots = allowedRoots ?? [process.cwd()];
  if (rawRoots.length === 0) {
    throw new Error("allowedRoots cannot be empty; pass null to disable root checks");
  }
  return rawRoots.map((r) => {
    if (typeof r !== "string" || !r.trim() || r.includes("\0")) {
      throw new Error("Invalid empty path in allowedRoots");
    }
    return resolveRealPathLexical(process.cwd(), r);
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

function registerLocalCiTools(server: McpServer, state: McpRuntimeState): void {
  server.registerTool(
    "pulse_doctor",
    {
      description:
        "Run environment diagnostics (runtime, git worktree, CI config, parseable jobs, write permissions, and available agent CLIs)",
      inputSchema: {
        repo: z.string().optional().describe("Repository root path (defaults to cwd)"),
      },
      annotations: READ_ONLY_LOCAL,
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

  server.registerTool(
    "pulse_list_agents",
    {
      description:
        "List built-in and configured CLI coding agent drivers and check which binaries are available on PATH",
      inputSchema: {
        repo: z.string().optional().describe("Repository root path (defaults to cwd)"),
      },
      annotations: READ_ONLY_LOCAL,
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
            available: spec ? which(spec.binary, repoRoot) : false,
            prompt_mode: spec?.promptMode ?? "arg",
          };
        });
        return jsonResult({ agents });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  const previewJobs = (repo: string | undefined, allowlist?: string[]) => {
    const repoRoot = resolveAllowedRepoDir(repo, state);
    const config = loadOptionalConfig(repoRoot);
    const platform = detectPlatform(repoRoot);
    const parsed = parseCIConfig(repoRoot, platform);
    const only = allowlist ?? config?.jobs?.include ?? null;
    const cached =
      !only && (config?.classification ?? "llm") === "llm" ? loadCache(repoRoot, parsed) : null;
    const filtered = previewFilter(
      parsed,
      {
        only,
        exclude: config?.jobs?.exclude ?? null,
      },
      cached,
    );
    return {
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
    };
  };

  server.registerTool(
    "pulse_list_jobs",
    {
      description:
        "Inspect CI configuration and list runnable vs skipped local CI jobs (read-only)",
      inputSchema: {
        repo: z.string().optional().describe("Repository root path (defaults to cwd)"),
        jobs: z.array(z.string()).optional().describe("Optional allowlist of job selectors"),
      },
      annotations: READ_ONLY_LOCAL,
    },
    async ({ repo, jobs: allowlist }) => {
      try {
        return jsonResult(previewJobs(repo, allowlist));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "pulse_dry_run",
    {
      description:
        "Preview runnable and skipped CI jobs using read-only cache without executing commands or invoking an LLM",
      inputSchema: {
        repo: z.string().optional().describe("Repository root path (defaults to cwd)"),
        jobs: z.array(z.string()).optional().describe("Optional allowlist of job selectors"),
      },
      annotations: READ_ONLY_LOCAL,
    },
    async ({ repo, jobs: allowlist }) => {
      try {
        return jsonResult({ mode: "dry_run", ...previewJobs(repo, allowlist) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "pulse_run",
    {
      description:
        "Run local CI jobs (verification-only by default with max_attempts=1; optional repair loop via built-in preset)",
      inputSchema: {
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
      annotations: RUN_HINTS,
    },
    async (params, extra) => runMcpLocalCi(params, state, extra.signal),
  );

  server.registerTool(
    "pulse_generate",
    {
      description:
        "Analyze a repository and optionally generate CI test/lint YAML using a read-only CLI agent (dry_run defaults to true)",
      inputSchema: {
        repo: z.string().optional().describe("Repository root path (defaults to cwd)"),
        agent: z.string().optional().describe("Agent preset name (default claude)"),
        agent_cmd: z
          .string()
          .optional()
          .describe("Inline CLI command template or JSON spec (requires --allow-agent-cmd)"),
        dry_run: z
          .boolean()
          .optional()
          .describe("When true (default), return repo analysis without calling an LLM"),
      },
      annotations: GENERATE_HINTS,
    },
    async ({ repo, agent, agent_cmd, dry_run }, extra) =>
      trackMcpTask(state, extra.signal, async (signal) => {
        const repoRoot = resolveAllowedRepoDir(repo, state);
        if (agent_cmd && !state.allowAgentCmd) {
          throw new Error(
            "agent_cmd is disabled in MCP server by default; start 'pulse mcp --allow-agent-cmd' to enable it",
          );
        }
        const agentName = agent ?? (agent_cmd ? "custom" : "claude");
        if (!isValidAgentName(agentName)) {
          throw new Error(`Invalid agent name: ${agentName}`);
        }
        const config = loadOptionalConfig(repoRoot);
        const { result } = await generateCiConfig(
          {
            agent: agentName,
            agentCmd: agent_cmd,
            repoRoot,
            config,
            dryRun: dry_run !== false,
            trustRepoAgents: state.trustRepoAgents,
          },
          signal,
        );
        return jsonResult(result);
      }),
  );

  server.registerTool(
    "pulse_history",
    {
      description: "Read compacted local CI verification history",
      inputSchema: {
        repo: z.string().optional().describe("Repository root path (defaults to cwd)"),
        job: z.string().optional().describe("Filter to a single job name"),
        limit: z.number().int().positive().max(500).optional().describe("Max finalized entries"),
      },
      annotations: READ_ONLY_LOCAL,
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
}

function registerPrAndGateTools(server: McpServer, state: McpRuntimeState): void {
  server.registerTool(
    "pulse_pr_status",
    {
      description:
        "Read-only GitHub PR check and review readiness inspection with optional bounded wait and approval gate",
      inputSchema: {
        repository: z.string().describe("GitHub repository in owner/repo format"),
        pr: z.number().int().positive().describe("Pull request number"),
        expected_head: oid.optional().describe("Exact head SHA expected by the caller"),
        required_checks: z
          .array(checkName)
          .optional()
          .describe("Checks required in addition to GitHub rules"),
        wait_seconds: z
          .number()
          .int()
          .min(0)
          .max(86400)
          .optional()
          .describe("Bounded wait duration in seconds (default 0)"),
        gate_path: z.string().optional().describe("Trusted policy evidence JSON path"),
      },
      annotations: READ_ONLY_OPEN,
    },
    async ({ repository, pr, wait_seconds, gate_path, expected_head, required_checks }, extra) =>
      trackMcpTask(state, extra.signal, async (signal) => {
        const resolvedGate = gate_path ? resolveAllowedFile(gate_path, null, state) : undefined;
        const result = await steward(
          {
            observe: (s) => observe(repository, pr, s, required_checks),
            gate: resolvedGate
              ? (head, s) =>
                  checkGate(
                    { repo: repository, pr },
                    head,
                    resolvedGate.filePath,
                    s,
                    resolvedGate.root ? { root: resolvedGate.root } : undefined,
                  )
              : undefined,
          },
          wait_seconds ?? 0,
          signal,
          { expectedHead: expected_head },
        );
        const output = PrOutputSchema.parse({
          schema_version: PROTOCOL_SCHEMA_VERSION,
          repo: repository,
          pr,
          ...result,
        });
        return jsonResult(output, result.status !== "ready");
      }),
  );

  server.registerTool(
    "pulse_gate_decide",
    {
      description: "Evaluate Autonomous PR approval gate evidence offline (pure TypeScript engine)",
      inputSchema: {
        evidence: z.record(z.string(), z.unknown()).describe("Gate evidence object"),
      },
      annotations: READ_ONLY_LOCAL,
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

  server.registerTool(
    "pulse_gate_policy_chain",
    {
      description: "Resolve applicable POLICY.md files for a list of repository paths",
      inputSchema: {
        root: z.string().optional().describe("Repository root directory"),
        paths: z.array(z.string()).min(1).describe("Repository-relative paths"),
        ref: z.string().optional().describe("Optional git ref (e.g. origin/main)"),
      },
      annotations: READ_ONLY_LOCAL,
    },
    async ({ root, paths, ref }, extra) =>
      trackMcpTask(state, extra.signal, async (signal) => {
        const repoRoot = resolveAllowedRepoDir(root, state);
        return jsonResult(await policyChainAsync(repoRoot, paths, ref ?? null, signal));
      }),
  );

  server.registerTool(
    "pulse_gate_health",
    {
      description:
        "Compute revert rate and check the outcomes ledger tripwire for a repository branch or ref",
      inputSchema: {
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
      annotations: READ_ONLY_LOCAL,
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

  server.registerTool(
    "pulse_gate_setup",
    {
      description: "Inspect what a repository still needs before zero-human landing",
      inputSchema: {
        repo: z.string().optional().describe("Repository directory"),
        ref: z.string().optional().describe("Target ref (default origin/main)"),
        since: z.string().optional().describe("Lookback window (default 30 days ago)"),
      },
      annotations: READ_ONLY_LOCAL,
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
}

export function createPulseMcpServer(options: PulseMcpServerOptions = {}): McpServer {
  const state: McpRuntimeState = {
    allowedRoots: resolveInitialRoots(options.allowedRoots),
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

  registerLocalCiTools(server, state);
  registerPrAndGateTools(server, state);

  return server;
}

export async function runMcpCommand(options: PulseMcpServerOptions = {}): Promise<number> {
  const server = createPulseMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  await new Promise<void>((resolveDone) => {
    let closing = false;
    const prevOnClose = transport.onclose;
    const close = () => {
      if (closing) return;
      closing = true;
      process.off("SIGINT", close);
      process.off("SIGTERM", close);
      process.off("SIGHUP", close);
      process.stdin.off("end", close);
      process.stdin.off("close", close);
      process.stdout.off("error", close);
      transport.onclose = prevOnClose;
      void shutdownPulseMcpServer(server).finally(resolveDone);
    };
    // R15: Hook transport close, stdin close/end, and stdout EPIPE so abrupt disconnects clean up locks & children.
    transport.onclose = () => {
      prevOnClose?.();
      close();
    };
    process.once("SIGINT", close);
    process.once("SIGTERM", close);
    process.once("SIGHUP", close);
    process.stdin.once("end", close);
    process.stdin.once("close", close);
    process.stdout.once("error", close);
  });
  return 0;
}
