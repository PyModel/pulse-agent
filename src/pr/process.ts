// SPDX-License-Identifier: MIT
import { type ChildProcess, spawn } from "node:child_process";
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
export const shepherdWorker = inDist
  ? resolve(here, "shepherd-worker.js")
  : existsSync(resolve(here, "shepherd-worker.ts"))
    ? resolve(here, "shepherd-worker.ts")
    : resolve(root, "dist/shepherd-worker.js");

const MAX_STDERR_DIAGNOSTIC_CHARS = 500;
const MAX_SESSION_LINE_BYTES = 16 * 1024 * 1024;
const WORKER_QUERY_TIMEOUT_MS = 60_000;

function formatStderrDiagnostic(stderr: string): string {
  const cleaned = redact(stripTerminalControl(stderr))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_STDERR_DIAGNOSTIC_CHARS);
  return cleaned ? `: ${cleaned}` : "";
}

function killGroup(proc: ChildProcess): void {
  const pid = proc.pid;
  if (pid === undefined || pid <= 1) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }
  }
}

export interface ShepherdSession {
  query(prRef: string, signal: AbortSignal): Promise<string>;
  close(): void;
}

interface ActiveWorker {
  proc: ChildProcess;
  dir: string;
  stderrTail: string;
}

/**
 * Persistent session-scoped Shepherd worker: imports `pr-engine` once across poll ticks
 * to avoid per-tick Node boot and module import overhead while keeping hard-abort cleanup.
 */
export function createShepherdSession(
  apiUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  binary = "node",
): ShepherdSession {
  let active: ActiveWorker | null = null;
  let nextId = 1;
  let closed = false;
  const pending = new Map<
    number,
    { resolve: (raw: string) => void; reject: (err: Error) => void }
  >();

  const teardownInstance = (inst: ActiveWorker | null, reason?: Error) => {
    if (!inst) return;
    const isCurrent = active === inst;
    if (isCurrent) active = null;
    inst.proc.stdin?.destroy();
    inst.proc.stdout?.destroy();
    inst.proc.stderr?.destroy();
    killGroup(inst.proc);
    try {
      rmSync(inst.dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup; directory may still be draining or already removed.
    }
    if (isCurrent && reason) {
      for (const [, p] of pending) p.reject(reason);
      pending.clear();
    }
  };

  const ensureStarted = (): ActiveWorker => {
    if (
      active &&
      !active.proc.killed &&
      active.proc.exitCode === null &&
      active.proc.signalCode === null
    ) {
      return active;
    }
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "pulse-shepherd-sess-"));
    chmodSync(dir, 0o700);
    const proc = spawn(binary, [shepherdWorker, "--session", apiUrl], {
      cwd: dir,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...env, TMPDIR: dir, TEMP: dir, TMP: dir },
    });
    const inst: ActiveWorker = { proc, dir, stderrTail: "" };
    active = inst;

    proc.stdin?.on("error", (err) => {
      teardownInstance(inst, err);
    });
    proc.stderr?.on("data", (chunk: Buffer) => {
      if (inst.stderrTail.length < 4096) inst.stderrTail += chunk.toString("utf8");
    });

    let lineBuf = "";
    proc.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      if (active !== inst) return;
      lineBuf += chunk;
      let start = 0;
      let nl = lineBuf.indexOf("\n", start);
      while (nl >= 0) {
        const line = lineBuf.slice(start, nl);
        start = nl + 1;
        if (Buffer.byteLength(line) > MAX_SESSION_LINE_BYTES) {
          lineBuf = "";
          teardownInstance(inst, new Error("Shepherd session response exceeded size limit"));
          return;
        }
        if (line.trim()) {
          try {
            const msg = JSON.parse(line) as { id?: number; payload?: string };
            const id = msg.id ?? 0;
            const entry = pending.get(id);
            if (entry) {
              pending.delete(id);
              if (typeof msg.payload === "string") entry.resolve(msg.payload);
              else entry.reject(new Error("Invalid Shepherd session frame"));
            }
          } catch {
            // Non-protocol output triggers close error when worker exits.
          }
        }
        nl = lineBuf.indexOf("\n", start);
      }
      if (start > 0) lineBuf = lineBuf.slice(start);
      if (Buffer.byteLength(lineBuf) > MAX_SESSION_LINE_BYTES) {
        lineBuf = "";
        teardownInstance(inst, new Error("Shepherd session response exceeded size limit"));
      }
    });

    proc.on("error", (err) => {
      teardownInstance(inst, err);
    });
    proc.on("close", (code) => {
      teardownInstance(
        inst,
        new Error(
          `${binary} session exited (${code ?? -1})${formatStderrDiagnostic(inst.stderrTail)}`,
        ),
      );
    });
    return inst;
  };

  return {
    async query(prRef: string, signal: AbortSignal): Promise<string> {
      signal.throwIfAborted();
      if (closed) throw new Error("Shepherd session closed");
      const inst = ensureStarted();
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
          teardownInstance(inst, reason);
          done(() => rejectQuery(reason));
        };
        const timer = setTimeout(() => {
          const err = new Error(`${binary} timed out`);
          teardownInstance(inst, err);
          done(() => rejectQuery(err));
        }, WORKER_QUERY_TIMEOUT_MS);
        signal.addEventListener("abort", onAbort, { once: true });
        pending.set(id, {
          resolve: (raw) => done(() => resolveQuery(raw)),
          reject: (err) => done(() => rejectQuery(err)),
        });
        const stdin = inst.proc.stdin;
        if (!stdin || stdin.destroyed || stdin.writableEnded || !stdin.writable) {
          const err = new Error("Shepherd session stdin closed");
          teardownInstance(inst, err);
          done(() => rejectQuery(err));
          return;
        }
        try {
          stdin.write(`${JSON.stringify({ id, pr: prRef })}\n`);
        } catch (err) {
          const writeErr = err instanceof Error ? err : new Error(String(err));
          teardownInstance(inst, writeErr);
          done(() => rejectQuery(writeErr));
        }
      });
    },
    close() {
      closed = true;
      teardownInstance(active, new Error("Shepherd session closed"));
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
