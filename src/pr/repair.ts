// SPDX-License-Identifier: MIT
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { parseCIConfig } from "../core/ci-parser.js";
import { applyFilter } from "../core/filter.js";
import { captureFiles } from "../core/git.js";
import type { CIJob } from "../core/models.js";
import { Runner } from "../core/runner.js";
import { PulseLock } from "../core/watcher.js";
import type { AgentDriver } from "../drivers/types.js";
import { capture } from "./process.js";
import { type Snapshot, isValidGitHubHost, isValidGitHubRepo, resolveGitHubHost } from "./types.js";

export interface RepairPlan {
  repo: string;
  check: string;
  job: string;
  files: string[];
  driver: AgentDriver;
  repoRoot?: string;
  host?: string;
}

export interface ParsedGitHubOrigin {
  host: string;
  repo: string;
}

const ALLOWED_SCHEMES = new Set(["https:", "http:", "ssh:"]);
const SCP_ORIGIN_RE = /^git@([^:/\s@]+):([^?\s#]+)$/;

function allowedOriginHosts(allowedHost?: string): Set<string> | null {
  const primary = (allowedHost?.trim() || resolveGitHubHost(process.env)).toLowerCase();
  if (!isValidGitHubHost(primary)) return null;
  const hosts = new Set([primary]);
  if (primary === "github.com") hosts.add("ssh.github.com");
  return hosts;
}

function normalizeOriginRepoPath(rawPath: string): string | null {
  if (!rawPath || rawPath.includes("\\") || rawPath.includes("%") || rawPath.includes("//")) {
    return null;
  }
  let cleaned = rawPath;
  if (cleaned.endsWith("/")) cleaned = cleaned.slice(0, -1);
  if (cleaned.toLowerCase().endsWith(".git")) cleaned = cleaned.slice(0, -4);
  return isValidGitHubRepo(cleaned) ? cleaned : null;
}

function hasDotPathSegment(trimmedUrl: string): boolean {
  const afterScheme = trimmedUrl.slice(trimmedUrl.indexOf("://") + 3);
  const slashIdx = afterScheme.indexOf("/");
  if (slashIdx === -1) return true;
  const rawPath = afterScheme.slice(slashIdx + 1);
  return rawPath.split("/").some((seg) => seg === "." || seg === "..");
}

function parseUrlOrigin(trimmed: string, hosts: Set<string>): ParsedGitHubOrigin | null {
  if (hasDotPathSegment(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    !ALLOWED_SCHEMES.has(parsed.protocol) ||
    parsed.search ||
    parsed.hash ||
    parsed.port === "0"
  ) {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (!hosts.has(host) || !parsed.pathname.startsWith("/")) return null;
  const repo = normalizeOriginRepoPath(parsed.pathname.slice(1));
  return repo ? { host, repo } : null;
}

function parseScpOrigin(trimmed: string, hosts: Set<string>): ParsedGitHubOrigin | null {
  const scp = SCP_ORIGIN_RE.exec(trimmed);
  if (!scp) return null;
  const host = (scp[1] ?? "").toLowerCase();
  const rawPath = scp[2] ?? "";
  if (!hosts.has(host) || rawPath.startsWith("/")) return null;
  const repo = normalizeOriginRepoPath(rawPath);
  return repo ? { host, repo } : null;
}

export function parseGitHubOrigin(url: string, allowedHost?: string): ParsedGitHubOrigin | null {
  const trimmed = url.trim();
  if (!trimmed || /[\s\p{Cc}\\]/u.test(trimmed)) return null;
  const hosts = allowedOriginHosts(allowedHost);
  if (!hosts) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return parseUrlOrigin(trimmed, hosts);
  }
  return parseScpOrigin(trimmed, hosts);
}

function assertOrigin(origin: string, repo: string, allowedHost?: string) {
  const parsed = parseGitHubOrigin(origin, allowedHost);
  if (!parsed || parsed.repo.toLowerCase() !== repo.toLowerCase()) {
    throw new Error("Git origin does not match the selected PR repository");
  }
}

export function matchesRepairJob(job: CIJob, selector: string): boolean {
  if (!selector.includes(":")) return false;
  return (
    job.name === selector ||
    (job.rawId !== undefined && `${job.sourceFile}:${job.rawId}` === selector) ||
    (!job.name.startsWith(`${job.sourceFile}:`) && `${job.sourceFile}:${job.name}` === selector)
  );
}

function allowedPaths(files: string[]) {
  const allowed = new Set(files);
  if (
    !allowed.size ||
    files.some((p) => !p || p.startsWith(".github/") || p === ".pulse.lock" || p.includes("\n"))
  )
    throw new Error("Supply exact tracked source paths");
  return allowed;
}

// An explicit mapping is required. A GitHub check label need not be a workflow job id.
export async function repair(snapshot: Snapshot, plan: RepairPlan, external: AbortSignal) {
  if (snapshot.state !== "failed" || !snapshot.failedChecks.includes(plan.check))
    throw new Error("No matching failed check");
  const lost = new AbortController();
  const signal = AbortSignal.any([external, lost.signal]);
  const startDir = resolve(plan.repoRoot ?? process.cwd());
  const toplevel = (
    await capture("git", ["rev-parse", "--show-toplevel"], signal, process.env, startDir)
  ).trim();
  if (!toplevel) throw new Error("Not inside a git repository");
  const root = realpathSync(toplevel);
  const git = (...args: string[]) => capture("git", args, signal, process.env, root);
  assertOrigin((await git("remote", "get-url", "origin")).trim(), plan.repo, plan.host);
  const allowed = allowedPaths(plan.files);

  const lock = new PulseLock(root, {
    registerSignals: false,
    onError: (error) => lost.abort(error),
  });
  lock.acquire();
  try {
    const assertHead = async () => {
      lock.assertHeld();
      if ((await git("rev-parse", "HEAD")).trim() !== snapshot.head)
        throw new Error("Local HEAD differs from the observed PR");
    };
    const changes = async () => {
      await assertHead();
      const status = await git(
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignore-submodules=none",
        "--",
        ".",
        ":(exclude,glob).pulse.lock*",
      );
      const paths = status.split("\0").filter(Boolean);
      if (paths.some((row) => !row.startsWith(" M ") || !allowed.has(row.slice(3))))
        throw new Error("Unexpected edits. Inspect the working tree before continuing");
      return paths.map((row) => row.slice(3));
    };
    if ((await changes()).length) throw new Error("Repair requires a clean checkout");
    const initial = captureFiles(root, plan.files);
    if ([...initial.values()].includes(null)) throw new Error("A selected source path is missing");
    const tracked = await git(
      "--literal-pathspecs",
      "ls-files",
      "--error-unmatch",
      "-z",
      "--",
      ...plan.files,
    );
    if (tracked.split("\0").filter(Boolean).length !== allowed.size)
      throw new Error("Select tracked files only");
    const jobs = parseCIConfig(root, "github").filter((j) => matchesRepairJob(j, plan.job));
    if (jobs.length !== 1 || applyFilter(jobs, { only: null })[0]?.skipReason)
      throw new Error("Expected one local verification job");
    let patch = "";
    const diff = () => git("diff", "--binary", "--no-ext-diff", "--no-textconv", "HEAD", "--");
    const driver: AgentDriver = {
      name: plan.driver.name,
      onOutput: null,
      async fix(context, abort) {
        if ((await changes()).length) throw new Error("Reproduction modified source files");
        const outcome = await plan.driver.fix(
          {
            ...context,
            command: `${context.command}\nOnly edit these tracked files: ${JSON.stringify(plan.files)}`,
          },
          abort,
          { allowedPaths: plan.files },
        );
        if (!outcome.applied) return outcome;
        if (!(await changes()).length) throw new Error("No source edits to verify");
        patch = await diff();
        if (!patch) throw new Error("No diff to verify");
        return outcome;
      },
    };
    const report = await new Runner(root, driver, { maxAttempts: 2 }).run(jobs, false, signal);
    signal.throwIfAborted();
    if (report.overallStatus !== "passed") {
      const phase = patch ? "Verification failed after edits" : "No verified repair";
      const attempts = report.jobs[0]?.attempts ?? 0;
      throw new Error(
        `${phase} for ${plan.job} after ${attempts} run(s). Inspect local changes and rerun the trusted job with --max-attempts 1`,
      );
    }
    const files = await changes();
    if ((await diff()) !== patch) throw new Error("Verification changed the candidate");
    lock.assertHeld();
    return files;
  } finally {
    lock.release();
  }
}
