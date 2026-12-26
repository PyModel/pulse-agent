// SPDX-License-Identifier: MIT
// Ephemeral detached git worktree isolation for zero-trust agent repairs.
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runProcess } from "../core/executor.js";
import { isPathInsideRoot, resolveRealPathLexical } from "../core/fs-guard.js";
import type { FixContext } from "../core/models.js";
import { redact } from "../util.js";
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

const BINARY_DIFF_FLAGS = ["diff", "--binary", "--no-ext-diff", "--no-textconv"] as const;
const PROTECTED_TOP_DIRS = new Set([".git", ".github", ".githooks", ".husky", ".pulse"]);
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

function fail(
  reason: string,
  driverLog = "",
  failureCode: DriverFailureCode = "spawn_error",
): DriverResult {
  return { applied: false, reason, driverLog, failureCode };
}

function hasSymlinkComponent(root: string, segments: readonly string[]): boolean {
  let cur = root;
  for (const seg of segments) {
    cur = join(cur, seg);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) break;
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

function isProtectedDestination(segments: readonly string[]): boolean {
  const first = segments[0]?.toLowerCase() ?? "";
  const last = segments[segments.length - 1]?.toLowerCase() ?? "";
  if (PROTECTED_TOP_DIRS.has(first) || segments.some((s) => s.toLowerCase() === ".git")) {
    return true;
  }
  return PROTECTED_BASENAMES.has(last);
}

function validateUntrackedCopies(
  cwd: string,
  wtDir: string,
  untracked: readonly string[],
): string | null {
  const realRoot = fs.realpathSync(cwd);
  for (const rel of untracked) {
    const segments = rel.split("/").filter(Boolean);
    if (!segments.length || segments.some((s) => s === "." || s === "..")) {
      return `Invalid untracked path from isolated worktree: ${rel}`;
    }
    if (isProtectedDestination(segments)) {
      return `Refused protected untracked destination from isolated worktree: ${rel}`;
    }
    if (hasSymlinkComponent(wtDir, segments) || hasSymlinkComponent(cwd, segments)) {
      return `Refused symlink traversal for untracked file: ${rel}`;
    }
    const src = join(wtDir, ...segments);
    const srcStat = fs.lstatSync(src, { throwIfNoEntry: false });
    if (!srcStat || !srcStat.isFile()) {
      return `Refused non-regular untracked file from isolated worktree: ${rel}`;
    }
    let resolvedDst: string;
    try {
      resolvedDst = resolveRealPathLexical(cwd, rel);
    } catch {
      return `Invalid untracked path from isolated worktree: ${rel}`;
    }
    const expectedDst = join(realRoot, ...segments);
    if (!isPathInsideRoot(realRoot, resolvedDst) || resolvedDst !== expectedDst) {
      return `Untracked file escapes or redirects inside repository: ${rel}`;
    }
    if (fs.lstatSync(expectedDst, { throwIfNoEntry: false }) !== undefined) {
      return `Refused to overwrite existing file from isolated worktree: ${rel}`;
    }
  }
  return null;
}

function copyValidatedUntracked(cwd: string, wtDir: string, untracked: readonly string[]): void {
  const realRoot = fs.realpathSync(cwd);
  const copied: string[] = [];
  try {
    for (const rel of untracked) {
      const segments = rel.split("/").filter(Boolean);
      if (hasSymlinkComponent(cwd, segments)) {
        throw new Error(`Symlink appeared along destination path: ${rel}`);
      }
      const src = join(wtDir, ...segments);
      const dst = join(realRoot, ...segments);
      fs.mkdirSync(dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
      copied.push(dst);
    }
  } catch (err) {
    for (const path of copied) {
      try {
        fs.unlinkSync(path);
      } catch {
        // Best-effort rollback of partial untracked copies.
      }
    }
    throw err;
  }
}

export async function runInIsolatedWorktree(
  context: FixContext,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  runInDir: (worktreeDir: string) => Promise<DriverResult>,
): Promise<DriverResult> {
  if (signal?.aborted) return fail("Isolated worktree aborted before start", "", "aborted");
  const cwd = context.repoRoot;
  const gitEnv = editEnvironment();
  let filterFlags = filterDisableFlags("");
  const git = (args: string[], dir = cwd, stdin?: string) =>
    runProcess("git", [...GIT_SAFE_FLAGS, ...filterFlags, ...args], {
      cwd: dir,
      env: gitEnv,
      stdin,
      signal,
      timeoutMs: Math.min(timeoutMs, 30_000),
    });
  // Uncancelled git helper for restoring user worktree state even after signal abort.
  const rollbackGit = (args: string[], dir = cwd, stdin?: string) =>
    runProcess("git", [...GIT_SAFE_FLAGS, ...filterFlags, ...args], {
      cwd: dir,
      env: gitEnv,
      stdin,
      timeoutMs: 10_000,
    });
  const gitFail = (res: { cancelled: boolean; stderr: string }, msg: string, log = "") =>
    res.cancelled || signal?.aborted
      ? fail("Isolated worktree aborted", log, "aborted")
      : fail(`${msg}: ${redact(res.stderr)}`, log);

  const baseDir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "pulse-wt-"));
  const wtDir = join(baseDir, "tree");
  let worktreeAdded = false;
  try {
    const fltCfg = await git([
      "config",
      "--null",
      "--get-regexp",
      "^filter\\..*\\.(clean|smudge|process)$",
    ]);
    if (fltCfg.cancelled || signal?.aborted) {
      return fail("Isolated worktree aborted", "", "aborted");
    }
    if (fltCfg.exitCode === 0) filterFlags = filterDisableFlags(fltCfg.stdout);

    const headRes = await git(["rev-parse", "--verify", "HEAD"]);
    if (headRes.exitCode !== 0) {
      return gitFail(headRes, "Failed to resolve HEAD for isolated worktree");
    }
    const headBefore = headRes.stdout.trim();

    const add = await git(["worktree", "add", "--detach", "--quiet", wtDir, headBefore]);
    if (add.exitCode !== 0) {
      return gitFail(add, "Failed to create isolated worktree");
    }
    worktreeAdded = true;

    // Preserve staged (HEAD -> index) and unstaged (index -> worktree) baselines separately.
    const stagedDiff = await git([...BINARY_DIFF_FLAGS, "--cached"]);
    if (stagedDiff.exitCode !== 0) return gitFail(stagedDiff, "Failed to read staged baseline");
    const unstagedDiff = await git([...BINARY_DIFF_FLAGS]);
    if (unstagedDiff.exitCode !== 0) {
      return gitFail(unstagedDiff, "Failed to read unstaged baseline");
    }

    if (stagedDiff.stdout.length > 0) {
      const seedStaged = await git(
        ["apply", "--index", "--binary", "--whitespace=nowarn", "-"],
        wtDir,
        stagedDiff.stdout,
      );
      if (seedStaged.exitCode !== 0) {
        return gitFail(seedStaged, "Failed to seed staged edits in isolated worktree");
      }
    }
    if (unstagedDiff.stdout.length > 0) {
      const seedUnstaged = await git(
        ["apply", "--binary", "--whitespace=nowarn", "-"],
        wtDir,
        unstagedDiff.stdout,
      );
      if (seedUnstaged.exitCode !== 0) {
        return gitFail(seedUnstaged, "Failed to seed unstaged edits in isolated worktree");
      }
    }

    const res = await runInDir(wtDir);
    if (!res.applied) return res;
    if (signal?.aborted) return fail("Isolated worktree aborted", res.driverLog, "aborted");

    const wtStaged = await git([...BINARY_DIFF_FLAGS, "--cached"], wtDir);
    if (wtStaged.exitCode !== 0) {
      return gitFail(wtStaged, "Failed to read worktree index diff", res.driverLog);
    }
    if (wtStaged.stdout !== stagedDiff.stdout) {
      return fail("Isolated worktree index changed unexpectedly during repair", res.driverLog);
    }

    const wtUnstaged = await git([...BINARY_DIFF_FLAGS], wtDir);
    if (wtUnstaged.exitCode !== 0) {
      return gitFail(wtUnstaged, "Failed to read worktree diff", res.driverLog);
    }

    const untrackedRaw = await git(["ls-files", "--others", "--exclude-standard", "-z"], wtDir);
    if (untrackedRaw.exitCode !== 0) {
      return gitFail(untrackedRaw, "Failed to list untracked worktree files", res.driverLog);
    }
    const untracked = untrackedRaw.stdout ? untrackedRaw.stdout.split("\0").filter(Boolean) : [];

    // Validate untracked copies and verify cwd HEAD + diffs did not drift before mutating cwd.
    const untrackedErr = validateUntrackedCopies(cwd, wtDir, untracked);
    if (untrackedErr) return fail(untrackedErr, res.driverLog);

    const curHead = await git(["rev-parse", "--verify", "HEAD"]);
    const curStaged = await git([...BINARY_DIFF_FLAGS, "--cached"]);
    const curUnstaged = await git([...BINARY_DIFF_FLAGS]);
    if (signal?.aborted || curHead.cancelled || curStaged.cancelled || curUnstaged.cancelled) {
      return fail("Isolated worktree aborted", res.driverLog, "aborted");
    }
    if (
      curHead.exitCode !== 0 ||
      curStaged.exitCode !== 0 ||
      curUnstaged.exitCode !== 0 ||
      curHead.stdout.trim() !== headBefore ||
      curStaged.stdout !== stagedDiff.stdout ||
      curUnstaged.stdout !== unstagedDiff.stdout
    ) {
      return fail(
        "Working tree or HEAD changed concurrently during isolated worktree repair",
        res.driverLog,
      );
    }

    let reversedBaseline = false;
    let appliedWorktreeDiff = false;
    const restoreCwd = async () => {
      if (appliedWorktreeDiff && wtUnstaged.stdout.length > 0) {
        await rollbackGit(
          ["apply", "--reverse", "--binary", "--whitespace=nowarn", "-"],
          cwd,
          wtUnstaged.stdout,
        ).catch(() => {});
      }
      if (reversedBaseline && unstagedDiff.stdout.length > 0) {
        await rollbackGit(
          ["apply", "--binary", "--whitespace=nowarn", "-"],
          cwd,
          unstagedDiff.stdout,
        ).catch(() => {});
      }
    };

    if (wtUnstaged.stdout !== unstagedDiff.stdout) {
      if (unstagedDiff.stdout.length > 0) {
        const checkRev = await git(
          ["apply", "--check", "--reverse", "--binary", "--whitespace=nowarn", "-"],
          cwd,
          unstagedDiff.stdout,
        );
        if (checkRev.exitCode !== 0) {
          return gitFail(
            checkRev,
            "Failed to reconcile pre-existing edits before applying worktree patch",
            res.driverLog,
          );
        }
        const revert = await git(
          ["apply", "--reverse", "--binary", "--whitespace=nowarn", "-"],
          cwd,
          unstagedDiff.stdout,
        );
        if (revert.exitCode !== 0) {
          return gitFail(
            revert,
            "Failed to reconcile pre-existing edits before applying worktree patch",
            res.driverLog,
          );
        }
        reversedBaseline = true;
      }

      if (wtUnstaged.stdout.length > 0) {
        const apply = await git(
          ["apply", "--binary", "--whitespace=nowarn", "-"],
          cwd,
          wtUnstaged.stdout,
        );
        if (apply.exitCode !== 0) {
          await restoreCwd();
          return gitFail(apply, "Failed to apply verified worktree patch", res.driverLog);
        }
        appliedWorktreeDiff = true;
      }
    }

    if (untracked.length > 0) {
      try {
        copyValidatedUntracked(cwd, wtDir, untracked);
      } catch (err) {
        await restoreCwd();
        return fail(
          `Failed to copy untracked files from isolated worktree: ${redact(String(err))}`,
          res.driverLog,
        );
      }
    }
    return res;
  } finally {
    if (worktreeAdded) {
      await rollbackGit(["worktree", "remove", "--force", wtDir], cwd).catch(() => {});
    }
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
}
