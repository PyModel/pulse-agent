// SPDX-License-Identifier: MIT
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runProcess } from "../core/executor.js";
import { redact, stripTerminalControl } from "../util.js";
import { resolveGitHubHost } from "./types.js";

const here = dirname(fileURLToPath(import.meta.url));
const inDist = existsSync(resolve(here, "../package.json"));
const root = resolve(here, inDist ? ".." : "../..");
export const shepherd = resolve(root, "vendor/pr-shepherd/bin/index.mjs");
export const shepherdWorker = inDist
  ? resolve(here, "shepherd-worker.js")
  : existsSync(resolve(here, "shepherd-worker.ts"))
    ? resolve(here, "shepherd-worker.ts")
    : resolve(root, "dist/shepherd-worker.js");

const MAX_STDERR_DIAGNOSTIC_CHARS = 500;

function formatStderrDiagnostic(stderr: string): string {
  const cleaned = redact(stripTerminalControl(stderr))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_STDERR_DIAGNOSTIC_CHARS);
  return cleaned ? `: ${cleaned}` : "";
}

export async function capture(
  binary: string,
  args: string[],
  signal: AbortSignal,
  env = process.env,
  cwd?: string,
): Promise<string> {
  // Defense-in-depth: never spawn shepherd-worker with cwd inside an untrusted repo.
  let isolatedCwd: string | undefined;
  if (cwd === undefined && args[0] === shepherdWorker) {
    isolatedCwd = mkdtempSync(join(realpathSync(tmpdir()), "pulse-shepherd-cwd-"));
    chmodSync(isolatedCwd, 0o700);
  }
  try {
    const result = await runProcess(binary, args, {
      cwd: cwd ?? isolatedCwd ?? process.cwd(),
      timeoutMs: 60_000,
      signal,
      // SIGKILL skips the worker's finally block. Keep its temporary home inside the parent's cleanup scope.
      env: isolatedCwd ? { ...env, TMPDIR: isolatedCwd, TEMP: isolatedCwd, TMP: isolatedCwd } : env,
    });
    signal.throwIfAborted();
    if (result.timedOut) throw new Error(`${binary} timed out`);
    if (result.exitCode !== 0) {
      throw new Error(
        `${binary} failed (exit ${result.exitCode})${formatStderrDiagnostic(result.stderr)}`,
      );
    }
    return result.stdout;
  } finally {
    if (isolatedCwd) rmSync(isolatedCwd, { recursive: true, force: true });
  }
}

// Listen only on an existing subscription. Creating or deleting a subscription
// would turn a read-only watch into a remote write.
export async function waitForEvent(subscription: string, ms: number, signal: AbortSignal) {
  const host = resolveGitHubHost(process.env);
  const result = await runProcess(
    "gh",
    ["event", "listen", "--subscription", subscription, "--timeout", `${Math.ceil(ms)}ms`],
    {
      cwd: process.cwd(),
      signal,
      timeoutMs: ms + 5000,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_HOST: host },
    },
  );
  signal.throwIfAborted();
  if (result.exitCode === 8 || result.timedOut) return;
  if (result.exitCode !== 0) {
    throw new Error(
      `GitHub event listener failed (exit ${result.exitCode})${formatStderrDiagnostic(result.stderr)}`,
    );
  }
  if (!result.stdout.trim()) throw new Error("Empty GitHub event");
}
