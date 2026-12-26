// SPDX-License-Identifier: MIT
import { randomUUID } from "node:crypto";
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
import { checkName, oid } from "../pr/evidence.js";
import { decide, healthAsync, policyChainAsync, setupAsync } from "../pr/gate-engine.js";
import { monitorPr } from "../pr/monitor.js";
import { redact, which } from "../util.js";
import { VERSION } from "../version.js";
import { inspectDoctor } from "./doctor.js";
import { generateCiConfig } from "./generate.js";
import { buildSelfContainedSkill } from "./integrate.js";

export interface PulseMcpServerOptions {
  allowedRoots?: string[] | null;
  allowAgentCmd?: boolean;
  trustRepoAgents?: boolean;
}

interface AsyncTaskRecord {
  id: string;
  tool: string;
  status: "working" | "completed" | "failed" | "cancelled";
  createdAt: string;
  finishedAt?: string;
  controller: AbortController;
  callerCancelled: boolean;
  done: Promise<void>;
  result?: ToolResponse;
}

interface McpRuntimeState {
  allowedRoots: string[] | null;
  allowAgentCmd: boolean;
  trustRepoAgents: boolean;
  closing: boolean;
  activeControllers: Set<AbortController>;
  activeRuns: Set<Promise<unknown>>;
  tasks: Map<string, AsyncTaskRecord>;
}

const MAX_TASKS = 64;
const SERVER_STATE = new WeakMap<McpServer, McpRuntimeState>();
const RO_LOCAL = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
const RO_OPEN = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;
const GEN_HINTS = {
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
const TASK_HINTS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;
const DENIED_REPO =
  "Repository path outside allowed MCP roots. Restart 'pulse mcp' with --root <dir> to authorize it.";
const DENIED_FILE =
  "File path outside allowed MCP roots. Restart 'pulse mcp' with --root <dir> to authorize it.";

function jsonResult(data: unknown, isError = false) {
  const structuredContent: Record<string, unknown> =
    typeof data === "object" && data !== null && !Array.isArray(data)
      ? { schema_version: PROTOCOL_SCHEMA_VERSION, ...(data as Record<string, unknown>) }
      : { schema_version: PROTOCOL_SCHEMA_VERSION, result: data };
  return {
    isError,
    structuredContent,
    content: [{ type: "text" as const, text: JSON.stringify(structuredContent, null, 2) }],
  };
}

type ToolResponse = ReturnType<typeof jsonResult>;
const errorResult = (err: unknown): ToolResponse =>
  jsonResult(
    { status: "error", message: redact(err instanceof Error ? err.message : String(err)) },
    true,
  );

function loadOptionalConfig(repoRoot: string) {
  try {
    return loadConfig(repoRoot);
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    return null;
  }
}

function assertRoot(candidate: string, state: McpRuntimeState, msg: string): string | null {
  if (state.allowedRoots === null) return null;
  const matched = state.allowedRoots.find((r) => isPathInsideRoot(r, candidate)) ?? null;
  if (!matched) throw new Error(msg);
  return matched;
}

function resolveLexicalChecked(
  anchor: string,
  raw: string,
  state: McpRuntimeState,
  deniedMsg: string,
  kind: string,
) {
  if (!raw.trim() || raw.includes("\0")) throw new Error(`Invalid ${kind} path`);
  let lexical: string;
  try {
    lexical = resolveRealPathLexical(anchor, raw);
  } catch {
    throw new Error(state.allowedRoots !== null ? deniedMsg : `Invalid ${kind} path`);
  }
  assertRoot(lexical, state, deniedMsg);
  return lexical;
}

function resolveRepoDir(rawRepo: string | undefined, state: McpRuntimeState): string {
  const input = rawRepo ?? ".";
  const lexical = resolveLexicalChecked(process.cwd(), input, state, DENIED_REPO, "repository");
  if (!lstatSync(lexical, { throwIfNoEntry: false }) || !statSync(lexical).isDirectory()) {
    throw new Error(`Repository directory not found: ${input}`);
  }
  const real = realpathSync(lexical);
  assertRoot(real, state, DENIED_REPO);
  return real;
}

function resolveAllowedFile(
  rawFile: string,
  state: McpRuntimeState,
): { filePath: string; root: string | null } {
  const lexical = resolveLexicalChecked(process.cwd(), rawFile, state, DENIED_FILE, "file");
  if (!existsSync(lexical)) throw new Error(`File not found: ${rawFile}`);
  const real = realpathSync(lexical);
  const matched = assertRoot(real, state, DENIED_FILE);
  if (!statSync(real).isFile()) throw new Error(`Expected regular file: ${rawFile}`);
  return { filePath: real, root: matched };
}

function resolveOptionalFile(rawFile: string, baseDir: string, state: McpRuntimeState): string {
  if (!rawFile.trim() || rawFile.includes("\0")) throw new Error("Invalid file path");
  const realBase = realpathSync(baseDir);
  const resolved = resolveRealPathLexical(realBase, rawFile);
  if (!isPathInsideRoot(realBase, resolved))
    throw new Error(`Path escapes repository root: ${rawFile}`);
  assertRoot(resolved, state, DENIED_FILE);
  if (lstatSync(resolved, { throwIfNoEntry: false })) {
    const realFile = assertContainedRegularFile(realBase, resolved);
    assertRoot(realFile, state, DENIED_FILE);
    return realFile;
  }
  return resolved;
}

async function trackTask(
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
  const p = (async () => {
    try {
      return signal.aborted
        ? errorResult(new Error("Request aborted"))
        : await work(signal, controller);
    } catch (err) {
      return errorResult(err);
    } finally {
      state.activeControllers.delete(controller);
    }
  })();
  state.activeRuns.add(p);
  try {
    return await p;
  } finally {
    state.activeRuns.delete(p);
  }
}

function spawnAsyncTask(
  state: McpRuntimeState,
  tool: string,
  work: (signal: AbortSignal, controller: AbortController) => Promise<ToolResponse>,
): ToolResponse {
  if (state.closing) return errorResult(new Error("MCP server shutting down"));
  if (state.tasks.size >= MAX_TASKS) {
    for (const [k, rec] of state.tasks) {
      if (rec.status !== "working") {
        state.tasks.delete(k);
        if (state.tasks.size < MAX_TASKS) break;
      }
    }
  }
  if (state.tasks.size >= MAX_TASKS) {
    return errorResult(
      new Error(
        `Maximum concurrent async tasks (${MAX_TASKS}) reached; cancel or wait for existing tasks`,
      ),
    );
  }
  const id = randomUUID();
  const controller = new AbortController();
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => {
    resolveDone = r;
  });
  const rec: AsyncTaskRecord = {
    id,
    tool,
    status: "working",
    createdAt: new Date().toISOString(),
    controller,
    callerCancelled: false,
    done,
  };
  state.tasks.set(id, rec);
  state.activeControllers.add(controller);
  const p = (async () => {
    try {
      const outcome = await work(controller.signal, controller);
      if (rec.callerCancelled) {
        rec.status = "cancelled";
        rec.result = errorResult(new Error("Task cancelled by caller"));
      } else {
        rec.result = outcome;
        rec.status = outcome.isError ? "failed" : "completed";
      }
    } catch (err) {
      rec.result = errorResult(err);
      rec.status = rec.callerCancelled ? "cancelled" : "failed";
    } finally {
      rec.finishedAt = new Date().toISOString();
      state.activeControllers.delete(controller);
      resolveDone();
    }
  })();
  state.activeRuns.add(p);
  void p.finally(() => state.activeRuns.delete(p));
  return jsonResult({ task_id: id, tool, status: "working", poll_hint_ms: 2000 });
}

interface McpRunParams {
  repo?: string;
  jobs: string[];
  max_attempts?: number;
  agent?: string;
  agent_cmd?: string;
  fail_fast?: boolean;
  async?: boolean;
}

async function executeMcpLocalCi(
  params: McpRunParams,
  state: McpRuntimeState,
  signal: AbortSignal,
  controller: AbortController,
): Promise<ToolResponse> {
  let lock: PulseLock | null = null;
  try {
    const repoRoot = resolveRepoDir(params.repo, state);
    if (params.agent_cmd && !state.allowAgentCmd) {
      throw new Error(
        "agent_cmd is disabled in MCP server by default; start 'pulse mcp --allow-agent-cmd' to enable it",
      );
    }
    if (params.agent && !isValidAgentName(params.agent))
      throw new Error(`Invalid agent name: ${params.agent}`);
    const config = loadOptionalConfig(repoRoot);
    const cfgAgent =
      config?.agent && (state.trustRepoAgents || listBuiltinAgents().includes(config.agent))
        ? config.agent
        : undefined;
    const agentName = params.agent || (params.agent_cmd ? "custom" : cfgAgent || "claude");
    const driver = createDriver(agentName, config, params.agent_cmd, {
      trustRepoAgents: state.trustRepoAgents,
    });
    if (!driver) {
      const valid = state.trustRepoAgents ? listConfiguredAgents(config) : listBuiltinAgents();
      throw new Error(`Unknown or untrusted agent '${agentName}'. Valid: ${valid.join(", ")}`);
    }
    const selected = applyFilter(parseCIConfig(repoRoot, detectPlatform(repoRoot)), {
      only: params.jobs,
      exclude: config?.jobs?.exclude ?? null,
    });
    requireSelection(selected, params.jobs);
    if (signal.aborted) return errorResult(new Error("Run aborted"));
    let lockError: Error | null = null;
    lock = new PulseLock(repoRoot, {
      inStateDir: true,
      registerSignals: false,
      onError: (err) => {
        lockError = err;
        controller.abort(err);
      },
    });
    lock.acquire();
    const report = await new Runner(repoRoot, driver, {
      maxAttempts: params.max_attempts ?? 1,
      failFast: params.fail_fast ?? false,
    }).run(selected, false, signal);
    if (lockError) return errorResult(lockError);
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
  } catch (err) {
    return errorResult(err);
  } finally {
    lock?.release();
  }
}

export async function shutdownPulseMcpServer(server: McpServer): Promise<void> {
  const state = SERVER_STATE.get(server);
  const drain = async () => {
    if (!state) return;
    for (const c of state.activeControllers) c.abort(new Error("MCP server shutting down"));
    while (state.activeRuns.size > 0) await Promise.allSettled(state.activeRuns);
  };
  if (state) state.closing = true;
  await drain();
  await server.close();
  await drain();
}

function registerTools(server: McpServer, state: McpRuntimeState): void {
  const repoOpt = z.string().optional();
  const syncTool = (fn: () => ToolResponse) => {
    try {
      return fn();
    } catch (err) {
      return errorResult(err);
    }
  };
  const previewJobs = (repo: string | undefined, allowlist?: string[]) => {
    const repoRoot = resolveRepoDir(repo, state);
    const config = loadOptionalConfig(repoRoot);
    const platform = detectPlatform(repoRoot);
    const parsed = parseCIConfig(repoRoot, platform);
    const only = allowlist ?? config?.jobs?.include ?? null;
    const cached =
      !only && (config?.classification ?? "llm") === "llm" ? loadCache(repoRoot, parsed) : null;
    const filtered = previewFilter(
      parsed,
      { only, exclude: config?.jobs?.exclude ?? null },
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
    "pulse_doctor",
    {
      description: "Check runtime, git, CI config, jobs, permissions, and agents",
      inputSchema: { repo: repoOpt },
      annotations: RO_LOCAL,
    },
    async ({ repo }, extra) =>
      trackTask(state, extra.signal, async (signal) => {
        const report = await inspectDoctor(resolveRepoDir(repo, state), {
          trustRepoAgents: state.trustRepoAgents,
          signal,
        });
        return jsonResult(report, !report.ok);
      }),
  );

  server.registerTool(
    "pulse_list_agents",
    {
      description: "List built-in/configured coding agents and PATH availability",
      inputSchema: { repo: repoOpt },
      annotations: RO_LOCAL,
    },
    async ({ repo }) =>
      syncTool(() => {
        const repoRoot = resolveRepoDir(repo, state);
        const config = loadOptionalConfig(repoRoot);
        const builtin = listBuiltinAgents();
        const configured = state.trustRepoAgents ? listConfiguredAgents(config) : builtin;
        return jsonResult({
          agents: configured.map((name) => {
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
          }),
        });
      }),
  );

  server.registerTool(
    "pulse_list_jobs",
    {
      description: "List runnable and skipped local CI jobs",
      inputSchema: { repo: repoOpt, jobs: z.array(z.string()).optional() },
      annotations: RO_LOCAL,
    },
    async ({ repo, jobs }) => syncTool(() => jsonResult(previewJobs(repo, jobs))),
  );

  server.registerTool(
    "pulse_dry_run",
    {
      description: "Preview CI jobs read-only without running commands or LLMs",
      inputSchema: { repo: repoOpt, jobs: z.array(z.string()).optional() },
      annotations: RO_LOCAL,
    },
    async ({ repo, jobs }) =>
      syncTool(() => jsonResult({ mode: "dry_run", ...previewJobs(repo, jobs) })),
  );

  server.registerTool(
    "pulse_run",
    {
      description: "Run local CI jobs (max_attempts=1 verify-only; async=true returns task_id)",
      inputSchema: {
        repo: repoOpt,
        jobs: z.array(z.string()).min(1),
        max_attempts: z.number().int().positive().max(10).optional(),
        agent: z.string().optional(),
        agent_cmd: z.string().optional(),
        fail_fast: z.boolean().optional(),
        async: z.boolean().optional(),
      },
      annotations: RUN_HINTS,
    },
    async (params, extra) =>
      params.async
        ? spawnAsyncTask(state, "pulse_run", (sig, ctrl) =>
            executeMcpLocalCi(params, state, sig, ctrl),
          )
        : trackTask(state, extra.signal, (sig, ctrl) =>
            executeMcpLocalCi(params, state, sig, ctrl),
          ),
  );

  server.registerTool(
    "pulse_generate",
    {
      description: "Analyze repo and optionally generate CI YAML (dry_run defaults true)",
      inputSchema: {
        repo: repoOpt,
        agent: z.string().optional(),
        agent_cmd: z.string().optional(),
        dry_run: z.boolean().optional(),
      },
      annotations: GEN_HINTS,
    },
    async ({ repo, agent, agent_cmd, dry_run }, extra) =>
      trackTask(state, extra.signal, async (signal) => {
        const repoRoot = resolveRepoDir(repo, state);
        if (agent_cmd && !state.allowAgentCmd) {
          throw new Error(
            "agent_cmd is disabled in MCP server by default; start 'pulse mcp --allow-agent-cmd' to enable it",
          );
        }
        const agentName = agent ?? (agent_cmd ? "custom" : "claude");
        if (!isValidAgentName(agentName)) throw new Error(`Invalid agent name: ${agentName}`);
        const { result } = await generateCiConfig(
          {
            agent: agentName,
            agentCmd: agent_cmd,
            repoRoot,
            config: loadOptionalConfig(repoRoot),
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
      description: "Read compacted local CI history",
      inputSchema: {
        repo: repoOpt,
        job: z.string().optional(),
        limit: z.number().int().positive().max(500).optional(),
      },
      annotations: RO_LOCAL,
    },
    async ({ repo, job, limit }) =>
      syncTool(() =>
        jsonResult(readHistory(resolveRepoDir(repo, state), { job, limit: limit ?? 50 })),
      ),
  );

  server.registerTool(
    "pulse_pr_status",
    {
      description:
        "Read-only GitHub PR readiness check with optional wait/gate (async=true returns task_id)",
      inputSchema: {
        repository: z.string(),
        pr: z.number().int().positive(),
        expected_head: oid.optional(),
        required_checks: z.array(checkName).optional(),
        wait_seconds: z.number().int().min(0).max(86400).optional(),
        gate_path: z.string().optional(),
        async: z.boolean().optional(),
      },
      annotations: RO_OPEN,
    },
    async (
      { repository, pr, wait_seconds, gate_path, expected_head, required_checks, async: isAsync },
      extra,
    ) => {
      const run = async (signal: AbortSignal) => {
        const result = await monitorPr(
          {
            repo: repository,
            pr,
            expectedHead: expected_head,
            requiredChecks: required_checks,
            waitSeconds: wait_seconds,
            gate: gate_path ? resolveAllowedFile(gate_path, state) : undefined,
          },
          signal,
        );
        return jsonResult(result, result.status !== "ready");
      };
      return isAsync
        ? spawnAsyncTask(state, "pulse_pr_status", (sig) => run(sig))
        : trackTask(state, extra.signal, (sig) => run(sig));
    },
  );

  server.registerTool(
    "pulse_task",
    {
      description: "Inspect, retrieve, cancel, or list async Pulse MCP tasks",
      inputSchema: {
        action: z.enum(["status", "result", "cancel", "list"]),
        task_id: z.string().optional(),
      },
      annotations: TASK_HINTS,
    },
    async ({ action, task_id }) => {
      if (action === "list") {
        return jsonResult({
          tasks: [...state.tasks.values()].map((t) => ({
            task_id: t.id,
            tool: t.tool,
            status: t.status,
            created_at: t.createdAt,
            ...(t.finishedAt ? { finished_at: t.finishedAt } : {}),
          })),
        });
      }
      if (!task_id) return errorResult(new Error("task_id is required"));
      const rec = state.tasks.get(task_id);
      if (!rec) return errorResult(new Error(`Unknown task_id: ${task_id}`));
      if (action === "cancel") {
        if (rec.status === "working") {
          rec.callerCancelled = true;
          rec.controller.abort(new Error("Task cancelled by caller"));
          await rec.done;
        }
        return jsonResult({ task_id: rec.id, tool: rec.tool, status: rec.status });
      }
      if (action === "result") {
        return rec.status === "working"
          ? jsonResult({ task_id: rec.id, status: "working", poll_hint_ms: 2000 })
          : (rec.result ?? jsonResult({ task_id: rec.id, status: rec.status }));
      }
      return jsonResult({
        task_id: rec.id,
        tool: rec.tool,
        status: rec.status,
        created_at: rec.createdAt,
        ...(rec.finishedAt ? { finished_at: rec.finishedAt } : {}),
      });
    },
  );

  server.registerTool(
    "pulse_gate_decide",
    {
      description: "Evaluate PR approval evidence offline",
      inputSchema: { evidence: z.record(z.string(), z.unknown()) },
      annotations: RO_LOCAL,
    },
    async ({ evidence }) =>
      syncTool(() => {
        const verdict = decide(evidence);
        return jsonResult(
          GateVerdictOutputSchema.parse({ schema_version: PROTOCOL_SCHEMA_VERSION, ...verdict }),
          !verdict.may_land,
        );
      }),
  );

  server.registerTool(
    "pulse_gate_policy_chain",
    {
      description: "Resolve applicable POLICY.md files for repo paths",
      inputSchema: { root: repoOpt, paths: z.array(z.string()).min(1), ref: z.string().optional() },
      annotations: RO_LOCAL,
    },
    async ({ root, paths, ref }, extra) =>
      trackTask(state, extra.signal, async (signal) =>
        jsonResult(await policyChainAsync(resolveRepoDir(root, state), paths, ref ?? null, signal)),
      ),
  );

  server.registerTool(
    "pulse_gate_health",
    {
      description: "Compute revert rate and outcomes ledger tripwire",
      inputSchema: {
        repo: repoOpt,
        branch: z.string().optional(),
        ref: z.string().optional(),
        since: z.string().optional(),
        until: z.string().optional(),
        outcomes: z.string().optional(),
        max_per_1000: z.number().optional(),
        min_merges: z.number().int().positive().optional(),
      },
      annotations: RO_LOCAL,
    },
    async (args, extra) =>
      trackTask(state, extra.signal, async (signal) => {
        const repoRoot = resolveRepoDir(args.repo, state);
        const outcomes =
          args.outcomes && !args.ref
            ? resolveOptionalFile(args.outcomes, repoRoot, state)
            : args.outcomes;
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
      description: "Check repo readiness for zero-human landing",
      inputSchema: { repo: repoOpt, ref: z.string().optional(), since: z.string().optional() },
      annotations: RO_LOCAL,
    },
    async ({ repo, ref, since }, extra) =>
      trackTask(state, extra.signal, async (signal) => {
        const report = await setupAsync(
          resolveRepoDir(repo, state),
          ref ?? "origin/main",
          since ?? "30 days ago",
          signal,
        );
        return jsonResult(report, !report.ready);
      }),
  );
}

export function createPulseMcpServer(options: PulseMcpServerOptions = {}): McpServer {
  const allowedRoots =
    options.allowedRoots === null
      ? null
      : (options.allowedRoots ?? [process.cwd()]).map((r) => {
          if (typeof r !== "string" || !r.trim() || r.includes("\0"))
            throw new Error("Invalid empty path in allowedRoots");
          return resolveRealPathLexical(process.cwd(), r);
        });
  if (allowedRoots !== null && allowedRoots.length === 0) {
    throw new Error("allowedRoots cannot be empty; pass null to disable root checks");
  }
  const state: McpRuntimeState = {
    allowedRoots,
    allowAgentCmd: options.allowAgentCmd === true,
    trustRepoAgents: options.trustRepoAgents === true,
    closing: false,
    activeControllers: new Set(),
    activeRuns: new Set(),
    tasks: new Map(),
  };
  const server = new McpServer({ name: "pulse-agent", version: VERSION });
  SERVER_STATE.set(server, state);
  server.resource("pulse-skill", "pulse://skill", async (uri) => ({
    contents: [
      { uri: uri.href, mimeType: "text/markdown", text: buildSelfContainedSkill("pulse") },
    ],
  }));
  registerTools(server, state);
  return server;
}

export async function runMcpCommand(options: PulseMcpServerOptions = {}): Promise<number> {
  const server = createPulseMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  await new Promise<void>((resolveDone) => {
    let closing = false;
    const prev = transport.onclose;
    const close = () => {
      if (closing) return;
      closing = true;
      for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(sig, close);
      process.stdin.off("end", close);
      process.stdin.off("close", close);
      process.stdout.off("error", close);
      transport.onclose = prev;
      void shutdownPulseMcpServer(server).finally(resolveDone);
    };
    transport.onclose = () => {
      prev?.();
      close();
    };
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(sig, close);
    process.stdin.once("end", close);
    process.stdin.once("close", close);
    process.stdout.once("error", close);
  });
  return 0;
}
