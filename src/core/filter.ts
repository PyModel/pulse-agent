// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { createHash } from "node:crypto";
import { join } from "node:path";
import { editEnvironment } from "../drivers/process.js";
import {
  type AgentRegistryConfig,
  type ResolveDriverOptions,
  resolveReadOnlyInvocation,
} from "../drivers/registry.js";
import { which } from "../util.js";
import { runProcess } from "./executor.js";
import type { CIJob } from "./models.js";
import { checkStateDirectory, readState, replaceState } from "./state.js";

const CACHE_DIR = ".pulse";
const CACHE_FILE = "jobs.json";

interface FilterConfig {
  only: string[] | null;
  exclude?: string[] | null;
}

function cachePath(repoRoot: string): string {
  return join(repoRoot, CACHE_DIR, CACHE_FILE);
}

function jobNamesHash(names: string[]): string {
  return createHash("sha256")
    .update([...names].sort().join("\n"))
    .digest("hex")
    .slice(0, 16);
}

export function loadCache(repoRoot: string, jobNames: string[]): Record<string, string> | null {
  const path = cachePath(repoRoot);
  const cached = readState(path);
  if (cached === null) return null;

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(cached);
  } catch {
    return null;
  }

  if (!data || typeof data !== "object") return null;
  if (data.hash !== jobNamesHash(jobNames)) return null;

  const classifications = data.jobs;
  if (typeof classifications !== "object" || classifications === null) return null;

  const result = classifications as Record<string, string>;
  const jobSet = new Set(jobNames);
  const classSet = new Set(Object.keys(result));
  if (jobSet.size !== classSet.size || [...jobSet].some((n) => !classSet.has(n))) return null;

  return parseClassification(JSON.stringify(result), jobNames);
}

export function saveCache(
  repoRoot: string,
  jobNames: string[],
  classifications: Record<string, string>,
): void {
  const dir = join(repoRoot, CACHE_DIR);
  checkStateDirectory(dir, true);
  replaceState(
    cachePath(repoRoot),
    `${JSON.stringify({ hash: jobNamesHash(jobNames), jobs: classifications }, null, 2)}\n`,
  );
}

const CLASSIFY_PROMPT = `Classify each CI job as either "verify" or "infra".

- **verify**: code quality jobs that make sense to run locally (lint, test, typecheck, build compilation, audit, format, check, coverage, analyze).
- **infra**: infrastructure jobs that should NOT run locally (deploy, docker build/push, publish, release, cleanup, sync, tag, migrate, seed, packaging artifacts like wheel builds, notifications, triggers).

Jobs:
{job_list}

Reply with ONLY a JSON object mapping each job name to "verify" or "infra". No markdown fences, no explanation. Example:
{{"lint": "verify", "test:unit": "verify", "deploy:prod": "infra"}}`;

export function readOnlyArgs(
  agent: string,
  prompt: string,
  config?: AgentRegistryConfig | null,
  agentCmd?: string,
  repoRoot = process.cwd(),
  options: ResolveDriverOptions = { trustRepoAgents: false },
): string[] {
  const invocation = resolveReadOnlyInvocation(agent, prompt, repoRoot, config, agentCmd, options);
  if (!invocation) throw new Error(`Unknown agent: ${agent}`);
  return invocation.args;
}

export async function classifyWithLLM(
  jobNames: string[],
  agent = "claude",
  repoRoot?: string,
  signal?: AbortSignal,
  config?: AgentRegistryConfig | null,
  agentCmd?: string,
  options: ResolveDriverOptions = { trustRepoAgents: false },
): Promise<Record<string, string> | null> {
  const jobList = jobNames.map((n) => `- ${n}`).join("\n");
  const prompt = CLASSIFY_PROMPT.replace("{job_list}", jobList);

  const cwd = repoRoot ?? process.cwd();
  const invocation = resolveReadOnlyInvocation(agent, prompt, cwd, config, agentCmd, options);
  if (!invocation || !which(invocation.binary)) return null;
  const result = await runProcess(invocation.binary, invocation.args, {
    cwd,
    env: editEnvironment(invocation.env),
    stdin: invocation.stdin,
    signal,
    timeoutMs: 30_000,
  });
  signal?.throwIfAborted();
  if (result.exitCode !== 0) throw new Error(`Classifier failed: ${agent} exit ${result.exitCode}`);
  return parseClassification(result.stdout, jobNames);
}

export function parseClassification(
  raw: string,
  jobNames: string[],
): Record<string, string> | null {
  let text = raw.trim();
  if (text.startsWith("```")) {
    const lines = text.split("\n").filter((ln) => !ln.startsWith("```"));
    text = lines.join("\n").trim();
  }

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start === -1 || end === -1) return null;
    try {
      data = JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
  }

  if (typeof data !== "object" || data === null) return null;

  const parsed = data as Record<string, unknown>;
  if (Array.isArray(parsed) || Object.keys(parsed).length !== new Set(jobNames).size) return null;
  const result: Record<string, string> = Object.create(null);
  for (const name of jobNames) {
    const val = parsed[name];
    if (val !== "verify" && val !== "infra") return null;
    result[name] = val;
  }

  return result;
}

function matchesAllowlist(jobName: string, allowlist: string[]): boolean {
  const separators = [":", "-", "_"];
  for (const entry of allowlist) {
    if (jobName === entry) return true;
    if (!jobName.startsWith(entry) || jobName.length <= entry.length) continue;
    const sep = jobName.charAt(entry.length);
    if (separators.includes(sep)) return true;
  }
  return false;
}

export function requireSelection(jobs: CIJob[], only: string[] | null) {
  const missing = only?.filter(
    (selector) => !jobs.some((job) => !job.skipReason && matchesAllowlist(job.name, [selector])),
  );
  if (missing?.length) throw new Error(`Requested jobs missing or blocked: ${missing.join(", ")}`);
  if (!jobs.some((job) => !job.skipReason)) throw new Error("No runnable CI jobs");
}

export function previewFilter(
  jobs: CIJob[],
  cfg: FilterConfig,
  classifications: Record<string, string> | null = null,
): CIJob[] {
  return jobs.map((job) => {
    const filtered = computeSkipReason(job.name, cfg, classifications);
    return { ...job, skipReason: filtered ?? job.skipReason };
  });
}

export function applyFilter(
  jobs: CIJob[],
  cfg: FilterConfig,
  classifications: Record<string, string> | null = null,
): CIJob[] {
  return jobs.map((job) => {
    const filtered = computeSkipReason(job.name, cfg, classifications);
    if (!filtered && job.skipReason) throw new Error(`${job.name}: ${job.skipReason}`);
    return { ...job, skipReason: filtered ?? job.skipReason };
  });
}

const WORKFLOW_PREFIX_RE = /^[^:]+\.ya?ml:(.+)$/i;
const PROTECTED_JOB_RE =
  /^(?:deploy|publish|release|docker[-_:](?:build|push)|pages|upload|pulse)/i;

function unqualifiedJobName(name: string): string {
  const match = WORKFLOW_PREFIX_RE.exec(name.trim());
  return match?.[1] ?? name;
}

function computeSkipReason(
  name: string,
  cfg: FilterConfig,
  classifications: Record<string, string> | null,
): string | null {
  const baseName = unqualifiedJobName(name);
  if (cfg.only !== null && !matchesAllowlist(name, cfg.only)) {
    return `not in --jobs allowlist ${JSON.stringify(cfg.only)}`;
  }
  if (cfg.only === null && classifications) {
    const label = classifications[name];
    if (label !== "verify" && label !== "infra") return "missing classification";
    if (label === "infra") return "infrastructure job (classified by LLM)";
  }
  if (
    cfg.exclude &&
    cfg.exclude.length > 0 &&
    (matchesAllowlist(name, cfg.exclude) ||
      (baseName !== name && matchesAllowlist(baseName, cfg.exclude)))
  ) {
    return `in exclude list ${JSON.stringify(cfg.exclude)}`;
  }
  if (PROTECTED_JOB_RE.test(baseName.trim())) return "infrastructure job (protected)";
  return null;
}
