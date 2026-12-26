// SPDX-License-Identifier: MIT
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { runProcess } from "../core/executor.js";
import { redact, stripTerminalControl } from "../util.js";
import { resolveGitHubHost } from "./types.js";

const here = dirname(fileURLToPath(import.meta.url));
const inDist = existsSync(resolve(here, "../package.json"));
const root = resolve(here, inDist ? ".." : "../..");
export const shepherdWorker = inDist
  ? resolve(here, "shepherd-worker.js")
  : existsSync(resolve(here, "shepherd-worker.ts"))
    ? resolve(here, "shepherd-worker.ts")
    : resolve(root, "dist/shepherd-worker.js");

const MAX_STDERR_DIAGNOSTIC_CHARS = 500;
const WORKER_QUERY_TIMEOUT_MS = 60_000;

function formatStderrDiagnostic(stderr: string): string {
  const cleaned = redact(stripTerminalControl(stderr))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_STDERR_DIAGNOSTIC_CHARS);
  return cleaned ? `: ${cleaned}` : "";
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined || pid <= 1) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already exited.
  }
}

export interface ShepherdSession {
  query(prRef: string, signal: AbortSignal): Promise<string>;
  close(): void;
}

/**
 * Persistent session-scoped Shepherd worker: imports `pr-engine` once and retains isolated
 * conditional-REST ETag / GraphQL caches across poll ticks while keeping hard-abort cleanup.
 */
export function createShepherdSession(
  apiUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  binary = "node",
): ShepherdSession {
  let child: ChildProcess | null = null;
  let isolatedDir: string | null = null;
  let nextId = 1;
  let closed = false;
  let stderrTail = "";
  const pending = new Map<
    number,
    { resolve: (raw: string) => void; reject: (err: Error) => void }
  >();

  const teardown = (reason?: Error) => {
    const proc = child;
    child = null;
    if (proc) {
      proc.stdin?.destroy();
      killGroup(proc.pid);
    }
    if (isolatedDir) {
      rmSync(isolatedDir, { recursive: true, force: true });
      isolatedDir = null;
    }
    if (reason) {
      for (const [, p] of pending) p.reject(reason);
      pending.clear();
    }
  };

  const ensureStarted = () => {
    if (child && !child.killed && child.exitCode === null) return child;
    isolatedDir = mkdtempSync(join(realpathSync(tmpdir()), "pulse-shepherd-sess-"));
    chmodSync(isolatedDir, 0o700);
    stderrTail = "";
    const proc = spawn(binary, [shepherdWorker, "--session", apiUrl], {
      cwd: isolatedDir,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...env, TMPDIR: isolatedDir, TEMP: isolatedDir, TMP: isolatedDir },
    });
    child = proc;
    proc.stderr?.on("data", (chunk: Buffer) => {
      if (stderrTail.length < 4096) stderrTail += chunk.toString("utf8");
    });
    const rl = createInterface({ input: proc.stdout! });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line) as { id?: number; payload?: string };
        const id = msg.id ?? 0;
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        if (typeof msg.payload === "string") entry.resolve(msg.payload);
        else entry.reject(new Error("Invalid Shepherd session frame"));
      } catch {
        // Non-protocol output triggers close error when worker exits.
      }
    });
    proc.on("error", (err) => {
      rl.close();
      teardown(err);
    });
    proc.on("close", (code) => {
      rl.close();
      teardown(
        new Error(`${binary} session exited (${code ?? -1})${formatStderrDiagnostic(stderrTail)}`),
      );
    });
    return proc;
  };

  return {
    async query(prRef: string, signal: AbortSignal): Promise<string> {
      signal.throwIfAborted();
      if (closed) throw new Error("Shepherd session closed");
      const proc = ensureStarted();
      const id = nextId++;
      return new Promise<string>((resolveQuery, rejectQuery) => {
        const done = (fn: () => void) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          pending.delete(id);
          fn();
        };
        const onAbort = () => {
          const reason =
            signal.reason instanceof Error ? signal.reason : new Error("Shepherd session aborted");
          teardown(reason);
          done(() => rejectQuery(reason));
        };
        const timer = setTimeout(() => {
          teardown(new Error(`${binary} timed out`));
          done(() => rejectQuery(new Error(`${binary} timed out`)));
        }, WORKER_QUERY_TIMEOUT_MS);
        signal.addEventListener("abort", onAbort, { once: true });
        pending.set(id, {
          resolve: (raw) => done(() => resolveQuery(raw)),
          reject: (err) => done(() => rejectQuery(err)),
        });
        proc.stdin?.write(`${JSON.stringify({ id, pr: prRef })}\n`);
      });
    },
    close() {
      closed = true;
      teardown(new Error("Shepherd session closed"));
    },
  };
}

export async function capture(
  binary: string,
  args: string[],
  signal: AbortSignal,
  env = process.env,
  cwd?: string,
): Promise<string> {
  let isolatedCwd: string | undefined;
  if (cwd === undefined && args[0] === shepherdWorker) {
    isolatedCwd = mkdtempSync(join(realpathSync(tmpdir()), "pulse-shepherd-cwd-"));
    chmodSync(isolatedCwd, 0o700);
  }
  try {
    const result = await runProcess(binary, args, {
      cwd: cwd ?? isolatedCwd ?? process.cwd(),
      timeoutMs: WORKER_QUERY_TIMEOUT_MS,
      signal,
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

export async function waitForEvent(
  subscription: string,
  ms: number,
  signal: AbortSignal,
  host = resolveGitHubHost(),
) {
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
