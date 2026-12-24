// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { execaSync } from "execa";
import type { CommitResult, GitSnapshot, PushResult } from "./models.js";

function run(args: string[], cwd: string) {
  try {
    const result = execaSync(
      "git",
      args[0] === "check-ignore" ? args : ["--literal-pathspecs", ...args],
      {
        cwd,
        reject: false,
        timeout: args[0] === "push" ? 120_000 : 30_000,
        killSignal: "SIGKILL",
        env: { GIT_TERMINAL_PROMPT: "0" },
      },
    );
    return { returncode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  } catch {
    return { returncode: -1, stdout: "", stderr: "git command failed" };
  }
}

export type RunSnapshot = GitSnapshot & {
  head: string | null;
  upstream: string | null;
  target: string | null;
};

export function currentBranch(repoRoot: string) {
  const result = run(["symbolic-ref", "--quiet", "--short", "HEAD"], repoRoot);
  return result.returncode === 0 ? result.stdout : null;
}

export function snapshot(repoRoot: string): RunSnapshot {
  const status = run(["status", "--porcelain", "--untracked-files=all"], repoRoot);
  const clean = status.returncode === 0 && status.stdout === "";

  const sha = run(["rev-parse", "--verify", "HEAD"], repoRoot);
  const head = sha.returncode === 0 ? sha.stdout : null;
  const branch = head ? currentBranch(repoRoot) : null;
  const tracking = run(["rev-parse", "--abbrev-ref", "@{u}"], repoRoot);
  const upstream = tracking.returncode === 0 ? tracking.stdout : null;
  let ahead = 0;
  if (upstream) {
    const count = run(["rev-list", "@{u}..HEAD", "--count"], repoRoot);
    ahead =
      count.returncode === 0 && /^\d+$/.test(count.stdout)
        ? Number(count.stdout)
        : Number.POSITIVE_INFINITY;
  }
  const remote = upstream
    ? run(["remote", "get-url", "--push", "--all", "origin"], repoRoot)
    : null;
  const target =
    remote?.returncode === 0 && remote.stdout && !remote.stdout.includes("\n")
      ? createHash("sha256").update(remote.stdout).digest("hex")
      : null;
  return { clean, branch, hasRemote: !!upstream, ahead, head, upstream, target };
}

function commitFailure(message: string): CommitResult {
  return { ok: false, sha: "", message, reason: "commit_failed" };
}

export type VerifiedFiles = ReadonlyMap<string, string | null>;

function worktreeObject(repoRoot: string, path: string): string | null {
  if (path.split("/").some((part) => ["", ".", "..", ".git"].includes(part)))
    throw new Error("Invalid fix path");
  const absolute = join(realpathSync(repoRoot), path);
  const info = lstatSync(absolute, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile() || realpathSync(absolute) !== absolute)
    throw new Error("Fix paths must reference regular files within the repository");
  const raw = run(["hash-object", "--no-filters", "--", path], repoRoot);
  if (raw.returncode !== 0 || !raw.stdout) throw new Error("Could not read fix path identity");
  return `${info.mode & 0o100 ? "100755" : "100644"} ${raw.stdout}`;
}

export function captureFiles(repoRoot: string, paths: string[]): VerifiedFiles {
  return new Map(paths.map((path) => [path, worktreeObject(repoRoot, path)]));
}

function matchesWorktree(repoRoot: string, paths: string[], verified: VerifiedFiles): boolean {
  return paths.every((path) => verified.get(path) === worktreeObject(repoRoot, path));
}

function matchesIndex(repoRoot: string, paths: string[], verified: VerifiedFiles): boolean {
  return paths.every((path) => {
    const entry = run(["ls-files", "--stage", "-z", "--", path], repoRoot);
    const expected = verified.get(path);
    return (
      entry.returncode === 0 &&
      entry.stdout === (expected === null ? "" : `${expected} 0\t${path}\0`)
    );
  });
}

function confirmCommit(
  repoRoot: string,
  tree: string,
  before?: RunSnapshot,
): CommitResult | string {
  const sha = run(["rev-parse", "--verify", "HEAD"], repoRoot);
  if (sha.returncode !== 0 || !sha.stdout) return commitFailure("Could not confirm the commit SHA");
  const actual = run(["rev-parse", `${sha.stdout}^{tree}`], repoRoot);
  const parent = run(["rev-parse", `${sha.stdout}^`], repoRoot);
  if (
    actual.returncode !== 0 ||
    actual.stdout !== tree ||
    (before && (parent.returncode !== 0 || parent.stdout !== before.head))
  ) {
    return {
      ...commitFailure(
        "Local commit differs from verified tree or parent. Inspect it before any push.",
      ),
      sha: sha.stdout,
    };
  }
  return sha.stdout;
}

export function commit(
  repoRoot: string,
  fixedJobs: string[],
  paths: string[],
  before?: RunSnapshot,
  verified: VerifiedFiles = captureFiles(repoRoot, paths),
): CommitResult {
  if (before) {
    const current = snapshot(repoRoot);
    if (
      !before.clean ||
      !before.branch ||
      !before.head ||
      current.head !== before.head ||
      current.branch !== before.branch ||
      current.target !== before.target ||
      current.upstream !== before.upstream
    )
      return commitFailure("Repository changed during verification");
  }
  const status = run(
    ["status", "--porcelain", "--untracked-files=all", "--no-renames", "-z"],
    repoRoot,
  );
  if (status.returncode !== 0) return commitFailure("Cannot read git status");
  const entries = status.stdout.split("\0").filter(Boolean);
  if (!entries.length)
    return { ok: false, sha: "", message: "no changes to commit", reason: "nothing_staged" };
  if (entries.some((line) => !["??", " M", " D", " T"].includes(line.slice(0, 2))))
    return commitFailure("Unexpected staged or conflicted files");
  const changed = entries.map((line) => line.slice(3));
  if (changed.some((path) => !paths.includes(path)))
    return commitFailure("Unexpected edits outside the selected fix paths");
  return stageAndCommit(repoRoot, fixedJobs, paths, changed, verified, before);
}

function stageAndCommit(
  repoRoot: string,
  fixedJobs: string[],
  paths: string[],
  changed: string[],
  verified: VerifiedFiles,
  before?: RunSnapshot,
): CommitResult {
  if (!matchesWorktree(repoRoot, paths, verified))
    return commitFailure("Fix paths changed after verification");
  const add = run(["add", "-A", "--", ...changed], repoRoot);
  if (add.returncode !== 0) return commitFailure("Could not stage fix paths");
  if (!matchesIndex(repoRoot, paths, verified))
    return commitFailure("Staged content differs from verified files. Inspect the index.");
  const tree = run(["write-tree"], repoRoot);
  if (tree.returncode !== 0 || !tree.stdout) return commitFailure("Could not read the staged tree");
  const message = `fix(pulse): ${fixedJobs.join(", ")}`;
  const result = run(["commit", "--only", "-m", message, "--", ...changed], repoRoot);
  if (result.returncode !== 0) return commitFailure("Commit failed. Inspect the staged fix paths.");
  const sha = confirmCommit(repoRoot, tree.stdout, before);
  if (typeof sha !== "string") return sha;
  return { ok: true, sha, message, reason: "ok" };
}

export function push(
  repoRoot: string,
  expected?: { before: RunSnapshot; sha: string },
): PushResult {
  const current = snapshot(repoRoot);
  const branch = current.branch;
  if (!current.clean || !branch || !current.head)
    return { ok: false, error: "Cannot push a dirty or detached checkout" };
  if (current.upstream && current.upstream !== `origin/${branch}`)
    return { ok: false, error: "Unexpected upstream" };
  if (expected) {
    const rejected = checkPush(repoRoot, branch, current, expected);
    if (rejected) return rejected;
  }
  const result = run(
    expected
      ? ["push", "--no-follow-tags", "origin", `${expected.sha}:refs/heads/${branch}`]
      : ["push", "--no-follow-tags", "-u", "origin", `refs/heads/${branch}:refs/heads/${branch}`],
    repoRoot,
  );
  return result.returncode === 0
    ? { ok: true, error: "" }
    : { ok: false, error: "Push failed. Verify the remote head before retrying." };
}

function checkPush(
  repoRoot: string,
  branch: string,
  current: RunSnapshot,
  expected: { before: RunSnapshot; sha: string },
): PushResult | null {
  const before = expected.before;
  if (
    !current.target ||
    before.target !== current.target ||
    current.head !== expected.sha ||
    before.branch !== branch ||
    before.upstream !== current.upstream ||
    before.ahead !== 0 ||
    current.ahead !== 1 ||
    !current.upstream ||
    ["main", "master"].includes(branch)
  ) {
    return { ok: false, error: "Refusing to push an unverified branch or revision" };
  }
  const parent = run(["rev-parse", "HEAD^"], repoRoot);
  if (parent.returncode !== 0 || parent.stdout !== before.head)
    return { ok: false, error: "Unexpected commit parent" };
  const remoteHead = run(["symbolic-ref", "refs/remotes/origin/HEAD"], repoRoot);
  if (remoteHead.returncode !== 0 || remoteHead.stdout === `refs/remotes/origin/${branch}`)
    return { ok: false, error: "Unknown or protected default branch" };
  return null;
}

export function pulseStateIgnored(repoRoot: string): boolean {
  const tracked = run(["ls-files", "--", ".pulse", ".pulse.lock"], repoRoot);
  if (tracked.returncode !== 0 || tracked.stdout) return false;
  return [".pulse/", ".pulse.lock"].every(
    (path) => run(["check-ignore", "-q", "--", path], repoRoot).returncode === 0,
  );
}
