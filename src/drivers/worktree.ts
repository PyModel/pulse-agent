// SPDX-License-Identifier: MIT
// Ephemeral detached git worktree isolation for zero-trust agent repairs.
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type RunProcessResult, runProcess } from "../core/executor.js";
import {
  type FileChange,
  type Fingerprint,
  MISSING,
  applyFileChanges,
  fingerprint,
  isFileFingerprint,
  lstatOrNull,
} from "../core/file-transaction.js";
import type { FixContext } from "../core/models.js";
import { redact } from "../util.js";
import { OTHER_CI_FILES } from "./ci-files.js";
import { editEnvironment, filterDisableFlags } from "./process.js";
import type { DriverFailureCode, DriverResult } from "./types.js";

const GIT_SAFE_FLAGS = [
  "--no-replace-objects",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.attributesfile=/dev/null",
  "-c",
  "diff.external=",
] as const;
const STAGED_PATCH = ["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv"];
const UNSTAGED_PATHS = ["diff", "--name-only", "--no-renames", "--no-ext-diff", "-z"];
const UNTRACKED_PATHS = ["ls-files", "--others", "--exclude-standard", "-z"];
const FILTER_CONFIG = [
  "config",
  "--null",
  "--get-regexp",
  "^filter\\..*\\.(clean|smudge|process)$",
];
const CLEANUP_TIMEOUT_MS = 10_000;

const PROTECTED_TOP_DIRS = new Set([
  ".git",
  ".github",
  ".githooks",
  ".husky",
  ".pulse",
  ...OTHER_CI_FILES.map((path) => path.toLowerCase()),
]);
const PROTECTED_BASENAMES = new Set([
  ".gitignore",
  ".gitattributes",
  ".gitmodules",
  ".gitlab-ci.yml",
  "bitbucket-pipelines.yml",
  ".pulse.yml",
  ".pulse.yaml",
  "policy.md",
]);

/** An expected refusal. The message is safe to show and the checkout is unchanged. */
class IsolationError extends Error {}

interface GitOptions {
  dir?: string;
  stdin?: string;
  allowExitOne?: boolean;
  /** For a quick step that must finish, because stopping it halfway leaves state behind. */
  uninterruptible?: boolean;
  /** Byte-transparent `latin1` for patches, whose content may not be UTF-8. */
  encoding?: "utf8" | "latin1";
}
type Git = (action: string, args: readonly string[], options?: GitOptions) => Promise<string>;

/** Everything in the checkout that differs from HEAD, except untracked files. */
interface Baseline {
  head: string;
  stagedPatch: string;
  unstaged: Map<string, Fingerprint>;
}

const fail = (
  reason: string,
  driverLog = "",
  failureCode: DriverFailureCode = "spawn_error",
): DriverResult => ({ applied: false, reason, driverLog, failureCode });

function parsePaths(output: string): string[] {
  const paths = output.split("\0").filter(Boolean);
  const invalid = paths.find((path) => path.includes("\uFFFD"));
  if (invalid) throw new IsolationError(`Unsupported file name encoding: ${invalid}`);
  return paths;
}

async function captureBaseline(git: Git, root: string): Promise<Baseline> {
  const head = await git("resolve HEAD", ["rev-parse", "--verify", "HEAD"]);
  const stagedPatch = await git("read staged edits", STAGED_PATCH, { encoding: "latin1" });
  const unstaged = parsePaths(await git("read unstaged edits", UNSTAGED_PATHS));
  return {
    head: head.trim(),
    stagedPatch,
    unstaged: new Map(unstaged.map((path) => [path, fingerprint(join(root, path))])),
  };
}

const sameBaseline = (a: Baseline, b: Baseline) =>
  a.head === b.head &&
  a.stagedPatch === b.stagedPatch &&
  a.unstaged.size === b.unstaged.size &&
  [...a.unstaged].every(([path, value]) => b.unstaged.get(path) === value);

/** Reproduce the user's index and unstaged edits inside the new worktree. */
async function seedWorktree(git: Git, root: string, tree: string, base: Baseline): Promise<void> {
  if (base.stagedPatch) {
    await git("seed staged edits", ["apply", "--index", "--binary", "--whitespace=nowarn", "-"], {
      dir: tree,
      stdin: base.stagedPatch,
      encoding: "latin1",
    });
  }
  for (const [path, state] of base.unstaged) {
    const source = join(root, path);
    const target = join(tree, path);
    if (fingerprint(target) === state) continue;
    fs.rmSync(target, { recursive: true, force: true });
    if (state === MISSING) continue;
    fs.mkdirSync(dirname(target), { recursive: true });
    if (isFileFingerprint(state)) fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    else if (state.startsWith("symlink:")) fs.symlinkSync(fs.readlinkSync(source), target);
    else throw new IsolationError(`Unsupported file type in working tree: ${path}`);
  }
}

function hasSymlinkedParent(root: string, segments: readonly string[]): boolean {
  let current = root;
  return segments.slice(0, -1).some((segment) => {
    current = join(current, segment);
    return lstatOrNull(current)?.isSymbolicLink() ?? false;
  });
}

export function isProtectedDestination(segments: readonly string[]): boolean {
  const lower = segments.map((segment) => segment.toLowerCase());
  return (
    PROTECTED_TOP_DIRS.has(lower[0] ?? "") ||
    lower.includes(".git") ||
    PROTECTED_BASENAMES.has(lower.at(-1) ?? "")
  );
}

function assertSafeChange(root: string, tree: string, change: FileChange, isNew: boolean): void {
  const { path, before, after } = change;
  const segments = path.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new IsolationError(`Invalid path from isolated worktree: ${path}`);
  }
  if (isNew && isProtectedDestination(segments)) {
    throw new IsolationError(`Refused protected destination from isolated worktree: ${path}`);
  }
  if (hasSymlinkedParent(tree, segments) || hasSymlinkedParent(root, segments)) {
    throw new IsolationError(`Refused symlink traversal from isolated worktree: ${path}`);
  }
  if (after !== MISSING && !isFileFingerprint(after)) {
    throw new IsolationError(`Refused symlink or special file from isolated worktree: ${path}`);
  }
  if (isNew && before !== MISSING) {
    throw new IsolationError(`Refused to overwrite existing file: ${path}`);
  }
}

/** List what the agent changed. The user's own edits are part of the starting point, not a change. */
async function collectChanges(
  git: Git,
  root: string,
  tree: string,
  originals: string,
  base: Baseline,
): Promise<FileChange[]> {
  const inTree = { dir: tree };
  const tracked = parsePaths(await git("read worktree edits", UNSTAGED_PATHS, inTree));
  const untracked = parsePaths(await git("list new worktree files", UNTRACKED_PATHS, inTree));
  const known = new Set([...tracked, ...base.unstaged.keys()]);
  const changes: FileChange[] = [];
  for (const path of new Set([...known, ...untracked])) {
    const change = {
      path,
      source: join(tree, path),
      before: base.unstaged.get(path) ?? fingerprint(join(root, path)),
      after: fingerprint(join(tree, path)),
    };
    if (change.before === change.after) continue;
    assertSafeChange(root, tree, change, !known.has(path));
    changes.push(change);
  }

  // The agent edited Git's checkout of each clean file. Refuse if the user's copy holds other bytes,
  // for example Git LFS content where the agent only saw a pointer.
  const clean = changes.filter(({ path }) => known.has(path) && !base.unstaged.has(path));
  if (clean.length) {
    await git(
      "read original files",
      ["checkout-index", "-z", "--stdin", `--prefix=${originals}/`],
      { dir: tree, stdin: clean.map(({ path }) => `${path}\0`).join("") },
    );
    const differs = clean.find(({ path, before }) => fingerprint(join(originals, path)) !== before);
    if (differs) {
      throw new IsolationError(`Checkout differs from the content the agent saw: ${differs.path}`);
    }
  }
  return changes;
}

/**
 * Run an agent in a detached worktree that mirrors the checkout, then land only the files it changed.
 * The checkout is written once, in a synchronous transaction, after every check has passed.
 */
export async function runInIsolatedWorktree(
  context: FixContext,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  runInDir: (worktreeDir: string) => Promise<DriverResult>,
): Promise<DriverResult> {
  if (signal?.aborted) return fail("Isolated worktree aborted before start", "", "aborted");
  const root = fs.realpathSync(context.repoRoot);
  const env = editEnvironment();
  let filterFlags = filterDisableFlags("");
  const execGit = (
    args: readonly string[],
    { dir = root, stdin, encoding }: GitOptions,
    limits: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<RunProcessResult> =>
    runProcess("git", [...GIT_SAFE_FLAGS, ...filterFlags, ...args], {
      cwd: dir,
      env,
      stdin,
      encoding,
      ...limits,
    });
  const git: Git = async (action, args, options = {}) => {
    const res = await execGit(args, options, {
      timeoutMs: Math.min(timeoutMs, 30_000),
      signal: options.uninterruptible ? undefined : signal,
    });
    signal?.throwIfAborted();
    if (res.exitCode !== 0 && !(options.allowExitOne && res.exitCode === 1)) {
      throw new IsolationError(`Failed to ${action} for isolated worktree: ${redact(res.stderr)}`);
    }
    return res.stdout;
  };

  const baseDir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "pulse-wt-"));
  const tree = join(baseDir, "tree");
  let worktreeAdded = false;
  let driverLog = "";
  try {
    filterFlags = filterDisableFlags(
      await git("read filter configuration", FILTER_CONFIG, { allowExitOne: true }),
    );
    const base = await captureBaseline(git, root);
    worktreeAdded = true;
    // Git leaves a locked registration in the user's repository if `worktree add` stops halfway.
    // Register the worktree first, which is instant, and keep only the checkout cancellable.
    await git(
      "register",
      ["worktree", "add", "--detach", "--no-checkout", "--quiet", tree, base.head],
      {
        uninterruptible: true,
      },
    );
    await git("check out files", ["reset", "--hard", "--quiet"], { dir: tree });
    await seedWorktree(git, root, tree, base);

    const result = await runInDir(tree);
    driverLog = result.driverLog;
    if (!result.applied) return result;
    signal?.throwIfAborted();

    const index = await git("read worktree index", STAGED_PATCH, { dir: tree, encoding: "latin1" });
    if (index !== base.stagedPatch) {
      return fail("Isolated worktree index changed unexpectedly during repair", driverLog);
    }
    const changes = await collectChanges(git, root, tree, join(baseDir, "originals"), base);
    if (!sameBaseline(base, await captureBaseline(git, root))) {
      return fail(
        "Working tree or HEAD changed concurrently during isolated worktree repair",
        driverLog,
      );
    }
    applyFileChanges(root, changes);
    return result;
  } catch (error) {
    if (signal?.aborted) return fail("Isolated worktree aborted", driverLog, "aborted");
    const message = error instanceof IsolationError ? error.message : `Isolated repair: ${error}`;
    return fail(redact(message), driverLog);
  } finally {
    if (worktreeAdded) {
      await execGit(
        ["worktree", "remove", "--force", tree],
        {},
        { timeoutMs: CLEANUP_TIMEOUT_MS },
      ).catch(() => {});
    }
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
}
