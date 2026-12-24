// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { spawn } from "node:child_process";
import { redact } from "../util.js";
import type { CIJob, ExecResult } from "./models.js";

interface ProcessOptions {
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  onStdout?: (chunk: string) => void;
}

interface ProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  cancelled: boolean;
}

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const IGNORED_STDIN_ERRORS = new Set([
  "EPIPE",
  "ECONNRESET",
  "ECANCELED",
  "EOF",
  "ERR_STREAM_DESTROYED",
]);

function validateTimeout(ms: number) {
  if (!Number.isFinite(ms) || ms <= 0 || ms > 2_147_483_647) {
    throw new RangeError("Timeout must fit a positive timer interval");
  }
}

function terminateGroup(pid: number | undefined) {
  if (pid === undefined || pid <= 1) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function processExitCode(code: number | null, cancelled: boolean, timedOut: boolean) {
  if (cancelled) return -1;
  if (timedOut) return 124;
  return code ?? -1;
}

/** Each child owns a new POSIX process group. Drain both streams before returning. */
export async function runProcess(
  binary: string,
  args: string[],
  options: ProcessOptions,
): Promise<ProcessResult> {
  const { cwd, env, signal, timeoutMs } = options;
  validateTimeout(timeoutMs);
  if (signal?.aborted)
    return { stdout: "", stderr: "", exitCode: -1, cancelled: true, timedOut: false };
  if (process.platform === "win32") throw new Error("Process group supervision requires POSIX");
  const deadline = performance.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const stdio: ["pipe" | "ignore", "pipe", "pipe"] = [
      options.stdin !== undefined ? "pipe" : "ignore",
      "pipe",
      "pipe",
    ];
    const child = spawn(binary, args, {
      cwd,
      env,
      stdio,
      detached: true,
    });
    const childStdin = child.stdin;
    const childStdout = child.stdout;
    const childStderr = child.stderr;
    if (!childStdout || !childStderr) {
      return reject(new Error("Missing child stdio pipes"));
    }

    let stdout = "";
    let stderr = "";
    let outBytes = 0;
    let errBytes = 0;
    let failure: Error | undefined;
    let cancelled = false;
    let timedOut = false;
    let exited = false;
    let stopped = false;

    function closePipes() {
      childStdin?.destroy();
      childStdout?.destroy();
      childStderr?.destroy();
    }
    function cleanupError(error: unknown) {
      const cause = failure ? new AggregateError([failure, error]) : error;
      failure = new Error("Failed to stop child process group", { cause });
      if (!exited) child.kill("SIGKILL");
      closePipes();
    }
    function kill() {
      try {
        terminateGroup(child.pid);
        stopped = true;
      } catch (error) {
        // Darwin can report EPERM for a zombie until libuv reaps the leader.
        // Stop a live leader by its child handle and recheck the group on exit.
        if (!exited && (error as NodeJS.ErrnoException).code === "EPERM") {
          child.kill("SIGKILL");
          return;
        }
        cleanupError(error);
      }
    }
    function fail(error: unknown) {
      failure ??= error instanceof Error ? error : new Error(String(error));
      if (!exited && !stopped) kill();
      closePipes();
    }

    if (options.stdin !== undefined && childStdin) {
      const payload = options.stdin;
      childStdin.on("error", (error: NodeJS.ErrnoException) => {
        if (
          cancelled ||
          timedOut ||
          exited ||
          stopped ||
          (error.code && IGNORED_STDIN_ERRORS.has(error.code))
        ) {
          return;
        }
        fail(error);
      });
      child.once("spawn", () => {
        if (cancelled || timedOut || exited || stopped || failure) {
          childStdin.destroy();
          return;
        }
        childStdin.end(payload);
      });
    }

    const timer = setTimeout(
      () => {
        if (!cancelled) timedOut = true;
        if (!exited && !stopped) kill();
        closePipes();
      },
      Math.ceil(deadline - performance.now()),
    );
    function abort() {
      if (timedOut) return;
      cancelled = true;
      if (!exited && !stopped) kill();
      closePipes();
    }
    signal?.addEventListener("abort", abort, { once: true });
    childStdout
      .setEncoding("utf8")
      .on("data", (chunk: string) => {
        if (failure) return;
        outBytes += Buffer.byteLength(chunk);
        if (outBytes > MAX_OUTPUT_BYTES) return fail(new Error("stdout exceeded 8 MiB"));
        stdout += chunk;
        try {
          options.onStdout?.(chunk);
        } catch (error) {
          fail(error);
        }
      })
      .on("error", fail);
    childStderr
      .setEncoding("utf8")
      .on("data", (chunk: string) => {
        if (failure) return;
        errBytes += Buffer.byteLength(chunk);
        if (errBytes > MAX_OUTPUT_BYTES) return fail(new Error("stderr exceeded 8 MiB"));
        stderr += chunk;
      })
      .on("error", fail);
    child.once("error", (error) => {
      failure ??= error;
      closePipes();
    });
    child.once("exit", () => {
      exited = true;
      // A shell can leave background children holding the pipes open even on success.
      if (!stopped) kill();
    });
    child.once("close", (code, termination) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (failure) return reject(failure);
      if (!cancelled && performance.now() >= deadline) timedOut = true;
      if (termination) stderr += `\nTerminated by ${termination}\n`;
      const exitCode = processExitCode(code, cancelled, timedOut);
      resolve({
        stdout,
        stderr,
        exitCode,
        timedOut,
        cancelled,
      });
    });
  });
}

export class LocalExecutor {
  constructor(
    public repoRoot: string,
    public timeoutSeconds = 300,
  ) {
    validateTimeout(timeoutSeconds * 1000);
  }

  async runJob(job: CIJob, signal?: AbortSignal): Promise<ExecResult> {
    const start = performance.now();
    const deadline = start + this.timeoutSeconds * 1000;
    const env = { ...process.env, PULSE_RUN: "1" };
    let log = "";
    const result = (exitCode: number, timedOut = false, cancelled = false): ExecResult => ({
      log: redact(log),
      exitCode,
      timedOut,
      cancelled,
      durationSeconds: (performance.now() - start) / 1000,
    });
    const timeout = () => {
      log += `\nPulse: command timed out after ${this.timeoutSeconds}s\n`;
      return result(124, true);
    };
    if (signal?.aborted) return result(-1, false, true);
    if (!job.script.some((cmd) => cmd.trim())) {
      log = "(job has no script commands)";
      return result(127);
    }
    for (const cmd of job.script) {
      if (signal?.aborted) return result(-1, false, true);
      const remaining = deadline - performance.now();
      if (remaining <= 0) return timeout();
      log += `$ ${cmd}\n`;
      const output = await runProcess("bash", ["-eo", "pipefail", "-c", cmd], {
        cwd: this.repoRoot,
        env,
        timeoutMs: remaining,
        signal,
      });
      log += output.stdout + output.stderr;
      if (output.cancelled) return result(-1, false, true);
      if (output.timedOut || performance.now() >= deadline) return timeout();
      if (output.exitCode !== 0) return result(output.exitCode);
    }
    return result(0);
  }
}
