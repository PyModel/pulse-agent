// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { spawn } from "node:child_process";
import { redact } from "../util.js";
import { assertContainedDirectory } from "./fs-guard.js";
import { gitWorktreeEnv } from "./git.js";
import type { CIJob, ExecResult } from "./models.js";

export interface RunProcessOptions {
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  /** Encoding of stdin and stdout. Use `latin1` to carry arbitrary bytes without loss. */
  encoding?: "utf8" | "latin1";
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  maxOutputBytes?: number;
}

export interface RunProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  cancelled: boolean;
}

export interface RunJobOptions {
  onLog?: (chunk: string) => void;
}

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_JOB_LOG_BYTES = 1024 * 1024;
const DRAIN_GRACE_MS = 250;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const IGNORED_STDIN_ERRORS = new Set([
  "EPIPE",
  "ECONNRESET",
  "ECANCELED",
  "EOF",
  "ERR_STREAM_DESTROYED",
]);

function validateTimeout(ms: number) {
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_TIMEOUT_MS) {
    throw new RangeError("Timeout must fit a positive timer interval");
  }
}

function validateMaxOutputBytes(bytes: number) {
  if (!Number.isInteger(bytes) || bytes <= 0) {
    throw new RangeError("maxOutputBytes must be a positive integer");
  }
}

function formatByteLimit(bytes: number): string {
  if (bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} MiB`;
  return `${bytes} bytes`;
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

function trimTailBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx) to keep valid UTF-8.
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

function buildJobEnv(job: CIJob, base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = base ? { ...base } : gitWorktreeEnv();
  env.CI = "true";
  if (job.env) {
    for (const [key, value] of Object.entries(job.env)) {
      if (ENV_KEY_RE.test(key) && typeof value === "string" && !value.includes("\0")) {
        env[key] = value;
      }
    }
  }
  env.PULSE_RUN = "1";
  return env;
}

function emitTerminationLine(
  termination: NodeJS.Signals | null,
  onStderr?: (chunk: string) => void,
): string {
  if (!termination) return "";
  const line = `\nTerminated by ${termination}\n`;
  try {
    onStderr?.(line);
  } catch {
    // Best-effort stderr callback on termination.
  }
  return line;
}

/** Each child owns a new POSIX process group. Drain both streams before returning. */
export async function runProcess(
  binary: string,
  args: string[],
  options: RunProcessOptions,
): Promise<RunProcessResult> {
  const { cwd, env, signal, timeoutMs, encoding = "utf8" } = options;
  const maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  validateTimeout(timeoutMs);
  validateMaxOutputBytes(maxOutputBytes);
  if (signal?.aborted)
    return { stdout: "", stderr: "", exitCode: -1, cancelled: true, timedOut: false };
  if (process.platform === "win32") throw new Error("Process group supervision requires POSIX");
  const deadline = performance.now() + timeoutMs;
  const limitLabel = formatByteLimit(maxOutputBytes);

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
    let timeoutFired = false;
    let exited = false;
    let stopped = false;
    let settled = false;
    let exitStatus: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let drainTimer: NodeJS.Timeout | null = null;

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
        if ((error as NodeJS.ErrnoException).code === "EPERM") {
          // Darwin can report EPERM for a zombie process group before/during reaping.
          if (!exited) {
            child.kill("SIGKILL");
            return;
          }
          // After the leader has exited and been reaped, EPERM on the precautionary
          // group sweep indicates a Darwin zombie/teardown or recycled-PID race.
          stopped = true;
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
    function finish(code: number | null, termination: NodeJS.Signals | null) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (drainTimer) clearTimeout(drainTimer);
      drainTimer = null;
      signal?.removeEventListener("abort", abort);
      if (failure) return reject(failure);
      const timedOut = !cancelled && timeoutFired;
      stderr += emitTerminationLine(termination, options.onStderr);
      resolve({
        stdout,
        stderr,
        exitCode: processExitCode(code, cancelled, timedOut),
        timedOut,
        cancelled,
      });
    }

    if (options.stdin !== undefined && childStdin) {
      const payload = options.stdin;
      childStdin.on("error", (error: NodeJS.ErrnoException) => {
        if (
          cancelled ||
          timeoutFired ||
          exited ||
          stopped ||
          (error.code && IGNORED_STDIN_ERRORS.has(error.code))
        ) {
          return;
        }
        fail(error);
      });
      child.once("spawn", () => {
        if (cancelled || timeoutFired || exited || stopped || failure) {
          childStdin.destroy();
          return;
        }
        childStdin.end(payload, encoding);
      });
    }

    const delayMs = Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.ceil(deadline - performance.now())));
    const timer = setTimeout(() => {
      if (settled || cancelled) return;
      timeoutFired = true;
      if (!exited && !stopped) kill();
      closePipes();
    }, delayMs);

    function abort() {
      if (settled || timeoutFired) return;
      cancelled = true;
      if (!exited && !stopped) kill();
      closePipes();
    }
    signal?.addEventListener("abort", abort, { once: true });

    childStdout
      .setEncoding(encoding)
      .on("data", (chunk: string) => {
        if (failure || settled) return;
        outBytes += Buffer.byteLength(chunk, encoding);
        if (outBytes > maxOutputBytes) return fail(new Error(`stdout exceeded ${limitLabel}`));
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
        if (failure || settled) return;
        errBytes += Buffer.byteLength(chunk);
        if (errBytes > maxOutputBytes) return fail(new Error(`stderr exceeded ${limitLabel}`));
        stderr += chunk;
        try {
          options.onStderr?.(chunk);
        } catch (error) {
          fail(error);
        }
      })
      .on("error", fail);

    child.once("error", (error) => {
      failure ??= error;
      closePipes();
    });

    child.once("exit", (code, termination) => {
      exited = true;
      exitStatus = code;
      exitSignal = termination;
      // A shell can leave background children holding the pipes open even on success.
      if (!stopped) kill();
      // If a setsid() grandchild still holds stdout/stderr open, finish cleanly after a short drain window.
      if (!settled) {
        drainTimer = setTimeout(() => {
          if (settled) return;
          closePipes();
          finish(exitStatus, exitSignal);
        }, DRAIN_GRACE_MS);
        drainTimer.unref();
      }
    });

    child.once("close", (code, termination) => {
      finish(code, termination);
    });
  });
}

function resolveJobWorkingDir(
  repoRoot: string,
  workingDir: string | undefined,
): { ok: true; cwd: string } | { ok: false; error: string } {
  if (!workingDir) return { ok: true, cwd: repoRoot };
  try {
    return { ok: true, cwd: assertContainedDirectory(repoRoot, workingDir) };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `Pulse: invalid working directory '${workingDir}': ${msg}\n` };
  }
}

async function executeBashCommand(
  cmd: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  appendLog: (chunk: string) => void,
  signal?: AbortSignal,
): Promise<RunProcessResult | { failedError: string }> {
  try {
    return await runProcess("bash", ["-eo", "pipefail", "-c", cmd], {
      cwd,
      env,
      timeoutMs,
      signal,
      onStdout: appendLog,
      onStderr: appendLog,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { failedError: `\nPulse: process failed: ${msg}\n` };
  }
}

function buildJobSteps(job: CIJob): Array<{ header: string; cmd: string; timeoutMs?: number }> {
  if (job.shellMode === "single-shell") {
    return [
      { header: job.script.map((line) => `$ ${line}\n`).join(""), cmd: job.script.join("\n") },
    ];
  }
  return job.script.map((cmd, i) => {
    const stepSec = job.stepTimeouts?.[i];
    return {
      header: `$ ${cmd}\n`,
      cmd,
      ...(stepSec !== undefined && Number.isFinite(stepSec) && stepSec > 0
        ? { timeoutMs: Math.round(stepSec * 1000) }
        : {}),
    };
  });
}

type StepResult = Omit<ExecResult, "durationSeconds" | "log"> & { timedOutSeconds?: number };

export class LocalExecutor {
  constructor(
    public repoRoot: string,
    public timeoutSeconds = 300,
    private readonly baseEnvironment?: NodeJS.ProcessEnv,
  ) {
    validateTimeout(timeoutSeconds * 1000);
  }

  private async runSteps(
    steps: Array<{ header: string; cmd: string; timeoutMs?: number }>,
    cwd: string,
    env: NodeJS.ProcessEnv,
    deadline: number,
    effectiveTimeoutSeconds: number,
    appendLog: (chunk: string) => void,
    signal?: AbortSignal,
  ): Promise<StepResult> {
    for (const step of steps) {
      if (signal?.aborted) return { exitCode: -1, timedOut: false, cancelled: true };
      appendLog(step.header);
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        return {
          exitCode: 124,
          timedOut: true,
          cancelled: false,
          timedOutSeconds: effectiveTimeoutSeconds,
        };
      }
      const stepCapped = step.timeoutMs !== undefined && step.timeoutMs < remaining;
      const stepBudget = stepCapped ? step.timeoutMs! : remaining;
      const output = await executeBashCommand(step.cmd, cwd, env, stepBudget, appendLog, signal);
      if ("failedError" in output) {
        appendLog(output.failedError);
        return { exitCode: 1, timedOut: false, cancelled: false, executionError: "process" };
      }
      if (output.cancelled) return { exitCode: -1, timedOut: false, cancelled: true };
      if (output.timedOut || performance.now() >= deadline) {
        return {
          exitCode: 124,
          timedOut: true,
          cancelled: false,
          timedOutSeconds:
            output.timedOut && stepCapped
              ? Math.max(1, Math.round(stepBudget / 1000))
              : effectiveTimeoutSeconds,
        };
      }
      if (output.exitCode !== 0)
        return { exitCode: output.exitCode, timedOut: false, cancelled: false };
    }
    return { exitCode: 0, timedOut: false, cancelled: false };
  }

  async runJob(job: CIJob, signal?: AbortSignal, options?: RunJobOptions): Promise<ExecResult> {
    const start = performance.now();
    const effectiveTimeoutSeconds =
      job.timeoutSeconds !== undefined &&
      Number.isFinite(job.timeoutSeconds) &&
      job.timeoutSeconds > 0
        ? Math.min(this.timeoutSeconds, job.timeoutSeconds)
        : this.timeoutSeconds;
    const deadline = start + effectiveTimeoutSeconds * 1000;
    const env = buildJobEnv(job, this.baseEnvironment);
    let log = "";
    let logBytes = 0;

    const appendLog = (chunk: string) => {
      if (!chunk) return;
      // Compact in batches to avoid re-encoding the entire tail for each small write.
      log += chunk;
      logBytes += Buffer.byteLength(chunk);
      if (logBytes > 2 * MAX_JOB_LOG_BYTES) {
        log = trimTailBytes(log, MAX_JOB_LOG_BYTES);
        logBytes = Buffer.byteLength(log);
      }
      options?.onLog?.(redact(chunk));
    };
    const result = (outcome: StepResult): ExecResult => {
      const { timedOutSeconds: _timedOutSeconds, ...execOutcome } = outcome;
      return {
        log: trimTailBytes(redact(log), MAX_JOB_LOG_BYTES),
        ...execOutcome,
        durationSeconds: (performance.now() - start) / 1000,
      };
    };

    if (signal?.aborted) return result({ exitCode: -1, timedOut: false, cancelled: true });
    if (!job.script.some((cmd) => cmd.trim())) {
      appendLog("(job has no script commands)");
      return result({
        exitCode: 127,
        timedOut: false,
        cancelled: false,
        executionError: "no_script",
      });
    }

    const dir = resolveJobWorkingDir(this.repoRoot, job.workingDir);
    if (!dir.ok) {
      appendLog(dir.error);
      return result({
        exitCode: 1,
        timedOut: false,
        cancelled: false,
        executionError: "working_directory",
      });
    }

    const outcome = await this.runSteps(
      buildJobSteps(job),
      dir.cwd,
      env,
      deadline,
      effectiveTimeoutSeconds,
      appendLog,
      signal,
    );
    if (outcome.timedOut) {
      appendLog(
        `\nPulse: command timed out after ${outcome.timedOutSeconds ?? effectiveTimeoutSeconds}s\n`,
      );
    }
    return result(outcome);
  }
}
