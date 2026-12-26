// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { isPathInsideRoot } from "./fs-guard.js";
import type { CommitResult, GitSnapshot, PushResult } from "./models.js";

const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const INLINE_HASH_MAX_BYTES = 16 * 1024 * 1024;
const STRIPPED_GIT_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const;

interface GitCommandResult {
  returncode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Git hooks may hand us repository and index overrides for a different checkout. */
export function gitWorktreeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of STRIPPED_GIT_ENV) {
    delete env[key];
  }
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env = gitWorktreeEnv();
  env.GPG_TTY = "";
  env.PINENTRY_USER_DATA = "non-interactive";
  return env;
}

function run(args: string[], cwd: string, input?: Buffer): GitCommandResult {
  const timeout = args[0] === "push" ? 120_000 : 30_000;
  const gitArgs = args[0] === "check-ignore" ? args : ["--literal-pathspecs", ...args];
  const result = spawnSync("git", gitArgs, {
    cwd,
    encoding: "utf8",
    timeout,
    killSignal: "SIGKILL",
    stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    input,
    maxBuffer: GIT_MAX_BUFFER,
    env: cleanGitEnv(),
  });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    const timedOut = code === "ETIMEDOUT";
    return {
      returncode: -1,
      stdout: "",
      stderr: timedOut ? `git ${args[0] ?? ""} timed out` : result.error.message,
      timedOut,
    };
  }
  return {
    returncode: result.status ?? -1,
    stdout: (result.stdout ?? "").replace(/\r?\n$/, ""),
    stderr: (result.stderr ?? "").replace(/\r?\n$/, ""),
    timedOut: false,
  };
}

function resolveGitTopLevel(repoRoot: string): string {
  const res = run(["rev-parse", "--show-toplevel"], repoRoot);
  if (res.returncode === 0 && res.stdout) {
    return realpathSync(res.stdout);
  }
  return realpathSync(repoRoot);
}

function readCoreFileMode(topLevel: string): boolean {
  const res = run(["config", "--bool", "core.fileMode"], topLevel);
  return !(res.returncode === 0 && res.stdout.trim() === "false");
}

function readRegularBytesNoFollow(
  absolute: string,
  expected: { dev: number; ino: number; size: number },
): Buffer {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(absolute, flags);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.dev !== expected.dev || st.ino !== expected.ino) {
      throw new Error("Fix path changed while reading");
    }
    const readCap = Math.min(INLINE_HASH_MAX_BYTES + 1, Math.max(st.size + 1, 1));
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(64 * 1024, readCap));
    while (total <= INLINE_HASH_MAX_BYTES) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
      total += n;
    }
    if (total > INLINE_HASH_MAX_BYTES) {
      throw new Error("Fix path grew beyond inline hash limit");
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

export type RunSnapshot = GitSnapshot & {
  head: string | null;
  upstream: string | null;
  target: string | null;
};

export interface CommitOptions {
  gpgSign?: boolean;
}

export function currentBranch(repoRoot: string) {
  const result = run(["symbolic-ref", "--quiet", "--short", "HEAD"], repoRoot);
  return result.returncode === 0 ? result.stdout : null;
}

export function snapshot(repoRoot: string): RunSnapshot {
  const status = run(
    ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"],
    repoRoot,
  );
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

function resolveExpectedMode(
  topLevel: string,
  path: string,
  infoMode: number,
  respectFileMode: boolean,
): string {
  if (respectFileMode) {
    return infoMode & 0o100 ? "100755" : "100644";
  }
  const existing = run(["ls-files", "--stage", "-z", "--", path], topLevel);
  if (existing.returncode === 0 && existing.stdout.length >= 6) {
    const mode = existing.stdout.slice(0, 6);
    if (mode === "100755" || mode === "100644") return mode;
  }
  return "100644";
}

function worktreeObject(topLevel: string, path: string, respectFileMode: boolean): string | null {
  if (path.includes("\0") || path.split("/").some((part) => ["", ".", "..", ".git"].includes(part)))
    throw new Error("Invalid fix path");
  const absolute = join(topLevel, path);
  if (!isPathInsideRoot(topLevel, absolute)) throw new Error("Invalid fix path");
  const info = lstatSync(absolute, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile() || realpathSync(absolute) !== absolute)
    throw new Error("Fix paths must reference regular files within the repository");
  const raw =
    info.size <= INLINE_HASH_MAX_BYTES
      ? run(
          ["hash-object", "--stdin", `--path=${path}`],
          topLevel,
          readRegularBytesNoFollow(absolute, info),
        )
      : run(["hash-object", "--", path], topLevel);
  if (raw.returncode !== 0 || !raw.stdout) throw new Error("Could not read fix path identity");
  const mode = resolveExpectedMode(topLevel, path, info.mode, respectFileMode);
  return `${mode} ${raw.stdout}`;
}

export function captureFiles(repoRoot: string, paths: string[]): VerifiedFiles {
  const topLevel = resolveGitTopLevel(repoRoot);
  const respectFileMode = readCoreFileMode(topLevel);
  return new Map(paths.map((path) => [path, worktreeObject(topLevel, path, respectFileMode)]));
}

function matchesWorktree(
  topLevel: string,
  paths: string[],
  verified: VerifiedFiles,
  respectFileMode: boolean,
): boolean {
  return paths.every(
    (path) => verified.get(path) === worktreeObject(topLevel, path, respectFileMode),
  );
}

function matchesIndex(topLevel: string, paths: string[], verified: VerifiedFiles): boolean {
  return paths.every((path) => {
    const entry = run(["ls-files", "--stage", "-z", "--", path], topLevel);
    const expected = verified.get(path);
    return (
      entry.returncode === 0 &&
      entry.stdout === (expected === null ? "" : `${expected} 0\t${path}\0`)
    );
  });
}

function confirmCommit(
  topLevel: string,
  tree: string,
  before?: RunSnapshot,
): CommitResult | string {
  const sha = run(["rev-parse", "--verify", "HEAD"], topLevel);
  if (sha.returncode !== 0 || !sha.stdout) return commitFailure("Could not confirm the commit SHA");
  const actual = run(["rev-parse", `${sha.stdout}^{tree}`], topLevel);
  const parent = run(["rev-parse", `${sha.stdout}^`], topLevel);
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
  verified?: VerifiedFiles,
  options?: CommitOptions,
): CommitResult {
  let topLevel: string;
  let respectFileMode: boolean;
  let resolvedVerified: VerifiedFiles;
  try {
    topLevel = resolveGitTopLevel(repoRoot);
    respectFileMode = readCoreFileMode(topLevel);
    resolvedVerified =
      verified ??
      new Map(paths.map((path) => [path, worktreeObject(topLevel, path, respectFileMode)]));
  } catch (error) {
    return commitFailure(
      error instanceof Error ? error.message : "Could not read fix path identity",
    );
  }

  if (before) {
    const current = snapshot(topLevel);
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
    [
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--no-renames",
      "--ignore-submodules=none",
      "-z",
    ],
    topLevel,
  );
  if (status.returncode !== 0) {
    return commitFailure(
      status.timedOut ? "Git status timed out before commit" : "Cannot read git status",
    );
  }
  const entries = status.stdout.split("\0").filter(Boolean);
  if (!entries.length)
    return { ok: false, sha: "", message: "no changes to commit", reason: "nothing_staged" };
  if (entries.some((line) => !["??", " M", " D", " T"].includes(line.slice(0, 2))))
    return commitFailure("Unexpected staged or conflicted files");
  const changed = entries.map((line) => line.slice(3));
  if (changed.some((path) => !paths.includes(path)))
    return commitFailure("Unexpected edits outside the selected fix paths");
  return stageAndCommit(
    topLevel,
    fixedJobs,
    paths,
    changed,
    resolvedVerified,
    respectFileMode,
    before,
    options,
  );
}

function stageAndCommit(
  topLevel: string,
  fixedJobs: string[],
  paths: string[],
  changed: string[],
  verified: VerifiedFiles,
  respectFileMode: boolean,
  before?: RunSnapshot,
  options?: CommitOptions,
): CommitResult {
  let worktreeMatches: boolean;
  try {
    worktreeMatches = matchesWorktree(topLevel, paths, verified, respectFileMode);
  } catch (error) {
    return commitFailure(
      error instanceof Error ? error.message : "Fix paths changed after verification",
    );
  }
  if (!worktreeMatches) return commitFailure("Fix paths changed after verification");
  const add = run(["add", "-A", "--", ...changed], topLevel);
  if (add.returncode !== 0) {
    return commitFailure(
      add.timedOut ? "Staging fix paths timed out" : "Could not stage fix paths",
    );
  }
  if (!matchesIndex(topLevel, paths, verified))
    return commitFailure("Staged content differs from verified files. Inspect the index.");
  const tree = run(["write-tree"], topLevel);
  if (tree.returncode !== 0 || !tree.stdout) return commitFailure("Could not read the staged tree");
  const message = `fix(pulse): ${fixedJobs.join(", ")}`;
  const commitArgs = options?.gpgSign
    ? ["commit", "--only", "-m", message, "--", ...changed]
    : ["commit", "--no-gpg-sign", "--only", "-m", message, "--", ...changed];
  const result = run(commitArgs, topLevel);
  if (result.returncode !== 0) {
    return commitFailure(
      result.timedOut
        ? "Commit timed out (disable commit.gpgsign or configure non-interactive signing)."
        : "Commit failed. Inspect the staged fix paths.",
    );
  }
  const sha = confirmCommit(topLevel, tree.stdout, before);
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
  if (result.returncode === 0) return { ok: true, error: "" };
  return {
    ok: false,
    error: result.timedOut
      ? "Push timed out. Verify network access and the remote head before retrying."
      : "Push failed. Verify the remote head before retrying.",
  };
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
  const topLevel = resolveGitTopLevel(repoRoot);
  const tracked = run(["ls-files", "--", ".pulse", ".pulse.lock"], topLevel);
  if (tracked.returncode !== 0 || tracked.stdout) return false;
  return [".pulse/.pulse.lock", ".pulse/history-head.json", ".pulse.lock"].every(
    (path) => run(["check-ignore", "-q", "--", path], topLevel).returncode === 0,
  );
}
