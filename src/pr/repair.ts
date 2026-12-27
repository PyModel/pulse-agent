// SPDX-License-Identifier: MIT
import { lstatSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseCIConfig } from "../core/ci-parser.js";
import { LocalExecutor } from "../core/executor.js";
import { applyFilter } from "../core/filter.js";
import type { CIJob } from "../core/models.js";
import { Runner } from "../core/runner.js";
import { PulseLock } from "../core/watcher.js";
import { editEnvironment } from "../drivers/process.js";
import type { AgentDriver } from "../drivers/types.js";
import { runInIsolatedWorktree } from "../drivers/worktree.js";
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
  jobEnvironment?: NodeJS.ProcessEnv;
  beforeFix?: (signal: AbortSignal) => Promise<void>;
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
  if (/^http:/i.test(origin)) throw new Error("Git origin must use HTTPS or SSH for repair");
  const parsed = parseGitHubOrigin(origin, allowedHost);
  if (!parsed || parsed.repo.toLowerCase() !== repo.toLowerCase()) {
    throw new Error("Git origin does not match the selected PR repository");
  }
}

export function matchesRepairJob(job: CIJob, selector: string): boolean {
  const prefix = `${job.sourceFile}:`;
  const id = job.rawId ?? (job.name.startsWith(prefix) ? job.name.slice(prefix.length) : job.name);
  return selector === `${prefix}${id}`;
}

function allowedPaths(files: string[]) {
  const allowed = new Set(files);
  if (
    !allowed.size ||
    files.some(
      (p) =>
        p.trim() !== p ||
        /[\\*?\p{Cc}]/u.test(p) ||
        /^\.(?:github|pulse|pulse\.lock)(?:\/|$)/i.test(p) ||
        p.split("/").some((s) => !s || s === "." || s === ".." || s.toLowerCase() === ".git"),
    )
  )
    throw new Error("Supply exact tracked source paths");
  return allowed;
}

function assertTracked(root: string, paths: string[], listing: string) {
  const missing = new Set(paths);
  for (const row of listing.split("\0")) {
    if (!row) continue;
    // Only normal stage-zero files. Git status can omit skip-worktree and assume-unchanged files.
    const entry = /^H 100(?:644|755) [0-9a-f]+ 0\t(.+)$/u.exec(row);
    const path = entry?.[1];
    if (!path || !missing.delete(path))
      throw new Error("Expected tracked workflow and source files with normal index flags");
    const absolute = join(root, path);
    const stat = lstatSync(absolute, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1 || realpathSync(absolute) !== absolute)
      throw new Error("Expected regular files without symlinks or hard links in the repository");
  }
  if (missing.size) throw new Error("The workflow and selected files must be tracked");
}

const RUN_LOCK = ".pulse/.pulse.lock";

// An explicit mapping is required. A GitHub check label need not be a workflow job id.
export async function repair(snapshot: Snapshot, plan: RepairPlan, external: AbortSignal) {
  external.throwIfAborted();
  if (snapshot.draft) throw new Error("Cannot repair a draft PR");
  if (snapshot.state !== "failed" || !snapshot.failedChecks.includes(plan.check))
    throw new Error("No matching failed check");
  const allowed = allowedPaths(plan.files);
  const selected = [...allowed];
  const lost = new AbortController();
  const signal = AbortSignal.any([external, lost.signal]);
  const startDir = resolve(plan.repoRoot ?? process.cwd());
  const env = plan.jobEnvironment ?? editEnvironment();
  const toplevel = (
    await capture("git", ["rev-parse", "--show-toplevel"], signal, env, startDir)
  ).replace(/\n$/, "");
  if (!toplevel) throw new Error("Not inside a git repository");
  const root = realpathSync(toplevel);
  const git = (...args: string[]) =>
    capture("git", ["--no-optional-locks", "--no-replace-objects", ...args], signal, env, root);
  const checkOrigin = async () =>
    assertOrigin((await git("remote", "get-url", "origin")).trim(), plan.repo, plan.host);
  await checkOrigin();
  if (await git("--literal-pathspecs", "ls-files", "-z", "--", RUN_LOCK))
    throw new Error("A tracked file occupies the run lock");

  const lock = new PulseLock(root, {
    inStateDir: true,
    registerSignals: false,
    onError: (error) => lost.abort(error),
  });
  lock.acquire();
  try {
    const jobs = parseCIConfig(root, "github").filter((j) => matchesRepairJob(j, plan.job));
    const job = jobs[0];
    if (!job || jobs.length !== 1 || applyFilter(jobs, { only: null })[0]?.skipReason)
      throw new Error("Expected one local verification job");
    const paths = [...selected, `.github/workflows/${job.sourceFile}`];
    const changes = async () => {
      lock.assertHeld();
      await checkOrigin();
      if ((await git("rev-parse", "HEAD")).trim() !== snapshot.head)
        throw new Error("Local HEAD differs from the observed PR");
      const listing = await git(
        "--literal-pathspecs",
        "ls-files",
        "-v",
        "--stage",
        "-z",
        "--",
        ...paths,
      );
      assertTracked(root, paths, listing);
      const status = await git(
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignore-submodules=none",
        "--no-renames",
      );
      const rows = status.split("\0").filter((row) => row && row !== `?? ${RUN_LOCK}`);
      if (rows.some((row) => !row.startsWith(" M ") || !allowed.has(row.slice(3))))
        throw new Error("Unexpected edits. Inspect the working tree before continuing");
      lock.assertHeld();
      return rows.map((row) => row.slice(3));
    };
    if ((await changes()).length) throw new Error("Repair requires a clean checkout");
    let patch = "";
    const diff = () => git("diff", "--binary", "--no-ext-diff", "--no-textconv", "HEAD", "--");
    const driver: AgentDriver = {
      name: plan.driver.name,
      onOutput: null,
      async fix(context, abort) {
        if ((await changes()).length) throw new Error("Reproduction modified source files");
        if (plan.beforeFix) {
          await plan.beforeFix(signal);
          signal.throwIfAborted();
          if ((await changes()).length) throw new Error("Checkout changed during PR refresh");
        }
        const outcome = await runInIsolatedWorktree(
          context,
          300_000,
          abort,
          async (worktreeDir) => {
            const inner = await plan.driver.fix(
              {
                ...context,
                repoRoot: worktreeDir,
                command: `${context.command}\nOnly edit these tracked files: ${JSON.stringify(selected)}`,
              },
              abort,
              { allowedPaths: selected, alreadyIsolated: true },
            );
            if (!inner.applied) return inner;
            const wtStatus = await capture(
              "git",
              [
                "--no-optional-locks",
                "--no-replace-objects",
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=all",
                "--ignore-submodules=none",
                "--no-renames",
              ],
              signal,
              env,
              worktreeDir,
            );
            const wtRows = wtStatus.split("\0").filter(Boolean);
            if (wtRows.some((row) => !row.startsWith(" M ") || !allowed.has(row.slice(3)))) {
              return {
                applied: false,
                reason:
                  "Unexpected edits in isolated worktree. Discarded without mutating checkout.",
                driverLog: inner.driverLog,
              };
            }
            return inner;
          },
        );
        if (!outcome.applied) return outcome;
        if (!(await changes()).length) throw new Error("No source edits to verify");
        patch = await diff();
        if (!patch) throw new Error("No diff to verify");
        return outcome;
      },
    };
    const executor = plan.jobEnvironment
      ? new LocalExecutor(root, undefined, plan.jobEnvironment)
      : undefined;
    const report = await new Runner(root, driver, { maxAttempts: 2 }, executor).run(
      jobs,
      false,
      signal,
    );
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
