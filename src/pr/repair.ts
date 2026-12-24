import { parseCIConfig } from "../core/ci-parser.js";
import { applyFilter } from "../core/filter.js";
import { captureFiles } from "../core/git.js";
import { Runner } from "../core/runner.js";
import { PulseLock } from "../core/watcher.js";
import type { AgentDriver } from "../drivers/types.js";
import { capture } from "./process.js";
import type { Snapshot } from "./types.js";

export interface RepairPlan {
  repo: string;
  check: string;
  job: string;
  files: string[];
  driver: AgentDriver;
}

function assertOrigin(origin: string, repo: string) {
  const identity = origin.match(
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i,
  )?.[1];
  if (identity?.toLowerCase() !== repo.toLowerCase())
    throw new Error("Git origin does not match the selected PR repository");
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
  const root = process.cwd();
  const git = (...args: string[]) => capture("git", args, signal);
  if ((await git("rev-parse", "--show-prefix")).trim())
    throw new Error("Run at the repository root");
  assertOrigin((await git("remote", "get-url", "origin")).trim(), plan.repo);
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
        ":(exclude).pulse.lock",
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
    const jobs = parseCIConfig(root, "github").filter(
      (j) => `${j.sourceFile}:${j.name}` === plan.job,
    );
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
