// SPDX-License-Identifier: MIT
// Ephemeral detached git worktree isolation for zero-trust agent repairs.
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runProcess } from "../core/executor.js";
import { isPathInsideRoot, resolveRealPathLexical } from "../core/fs-guard.js";
import type { FixContext } from "../core/models.js";
import { redact } from "../util.js";
import { editEnvironment } from "./process.js";
import type { DriverResult } from "./types.js";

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

export async function runInIsolatedWorktree(
  context: FixContext,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  runInDir: (worktreeDir: string) => Promise<DriverResult>,
): Promise<DriverResult> {
  const cwd = context.repoRoot;
  const gitEnv = editEnvironment();
  const git = (args: string[], dir = cwd, stdin?: string) =>
    runProcess("git", [...GIT_SAFE_FLAGS, ...args], {
      cwd: dir,
      env: gitEnv,
      stdin,
      signal,
      timeoutMs: Math.min(timeoutMs, 30_000),
    });

  const baseDir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "pulse-wt-"));
  const wtDir = join(baseDir, "tree");
  let worktreeAdded = false;
  try {
    const add = await git(["worktree", "add", "--detach", "--quiet", wtDir, "HEAD"]);
    if (add.exitCode !== 0) {
      return {
        applied: false,
        reason: `Failed to create isolated worktree: ${redact(add.stderr)}`,
        driverLog: "",
        failureCode: "spawn_error",
      };
    }
    worktreeAdded = true;

    const existingDiff = await git(["diff", "--binary", "--no-ext-diff", "--no-textconv", "HEAD"]);
    if (existingDiff.exitCode === 0 && existingDiff.stdout.length > 0) {
      await git(["apply", "--binary", "--whitespace=nowarn", "-"], wtDir, existingDiff.stdout);
    }

    const res = await runInDir(wtDir);
    if (!res.applied) return res;

    const trackedDiff = await git(
      ["diff", "--binary", "--no-ext-diff", "--no-textconv", "HEAD"],
      wtDir,
    );
    const untrackedRaw = await git(["ls-files", "--others", "--exclude-standard", "-z"], wtDir);
    const untracked = untrackedRaw.stdout ? untrackedRaw.stdout.split("\0").filter(Boolean) : [];

    if (trackedDiff.stdout.length > 0) {
      if (existingDiff.stdout.length > 0) {
        const revert = await git(
          ["apply", "--reverse", "--binary", "--whitespace=nowarn", "-"],
          cwd,
          existingDiff.stdout,
        );
        if (revert.exitCode !== 0) {
          return {
            applied: false,
            reason: "Failed to reconcile pre-existing edits before applying worktree patch",
            driverLog: res.driverLog,
            failureCode: "spawn_error",
          };
        }
      }
      const apply = await git(
        ["apply", "--binary", "--whitespace=nowarn", "-"],
        cwd,
        trackedDiff.stdout,
      );
      if (apply.exitCode !== 0) {
        return {
          applied: false,
          reason: `Failed to apply verified worktree patch: ${redact(apply.stderr)}`,
          driverLog: res.driverLog,
          failureCode: "spawn_error",
        };
      }
    }
    const realRoot = fs.realpathSync(cwd);
    for (const rel of untracked) {
      const src = join(wtDir, rel);
      const dst = join(cwd, rel);
      if (!isPathInsideRoot(realRoot, resolveRealPathLexical(cwd, rel))) continue;
      fs.mkdirSync(dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
    return res;
  } finally {
    if (worktreeAdded) {
      await runProcess("git", [...GIT_SAFE_FLAGS, "worktree", "remove", "--force", wtDir], {
        cwd,
        env: gitEnv,
        timeoutMs: 10_000,
      }).catch(() => {});
    }
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
}
