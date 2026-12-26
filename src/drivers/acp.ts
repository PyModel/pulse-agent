// SPDX-License-Identifier: MIT
// Agent Client Protocol (ACP) stdio JSON-RPC 2.0 driver.
import { type ChildProcess, spawn } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import type { FixContext } from "../core/models.js";
import { redact, which } from "../util.js";
import { VERSION } from "../version.js";
import { createRedactedStreamEmitter } from "./generic.js";
import { editEnvironment, verifyPostFixChanges } from "./process.js";
import { buildPrompt } from "./prompt.js";
import type { AgentDriver, AgentDriverSpec, DriverResult, FixOptions } from "./types.js";

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_ACP_LINE_BYTES = 8 * 1024 * 1024;
const CLOSE_GRACE_MS = 500;
// Every other stop reason (refusal, cancelled, max_tokens, max_turn_requests) leaves the work unfinished.
const COMPLETED_STOP_REASON = "end_turn";

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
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

function resolveSpawnBinary(binary: string, repoRoot: string): string {
  if (!isAbsolute(binary) && (binary.includes("/") || binary.includes("\\"))) {
    return resolve(repoRoot, binary);
  }
  return binary;
}

function extractSessionUpdateText(params: Record<string, unknown> | undefined): string {
  const update = params?.update as Record<string, unknown> | undefined;
  const content = update?.content as Record<string, unknown> | undefined;
  if (typeof content?.text === "string") return content.text;
  if (typeof params?.text === "string") return params.text;
  return "";
}

/** Decline without cancelling the turn, so the agent can continue within its granted access. */
function declinePermission(params: Record<string, unknown> | undefined) {
  const options = Array.isArray(params?.options) ? params.options : [];
  const reject = options.find(
    (option) => option?.kind === "reject_once" && typeof option.optionId === "string",
  );
  return reject
    ? { outcome: "selected", optionId: reject.optionId as string }
    : { outcome: "cancelled" };
}

export class AcpDriver implements AgentDriver {
  readonly name: string;
  readonly binary: string;
  readonly timeoutSeconds: number;
  onOutput: ((log: string) => void) | null = null;

  constructor(private readonly spec: AgentDriverSpec) {
    this.name = spec.name;
    this.binary = spec.binary;
    this.timeoutSeconds = spec.timeoutSeconds ?? 600;
  }

  async fix(
    context: FixContext,
    signal?: AbortSignal,
    options?: FixOptions,
  ): Promise<DriverResult> {
    const started = performance.now();
    if (signal?.aborted) {
      return { applied: false, reason: "Aborted", driverLog: "", failureCode: "aborted" };
    }
    if (options?.model) {
      return {
        applied: false,
        reason: "ACP protocol does not support per-run --model override",
        driverLog: "",
        failureCode: "unavailable",
        durationMs: Math.round(performance.now() - started),
      };
    }
    if (!which(this.binary, context.repoRoot)) {
      return {
        applied: false,
        reason: `${this.binary} not found in PATH`,
        driverLog: "",
        failureCode: "unavailable",
        durationMs: Math.round(performance.now() - started),
      };
    }

    const prompt = buildPrompt(context, { retryDiff: options?.retryDiff });
    const reqTimeoutSec = options?.timeoutSeconds ?? this.timeoutSeconds;
    const safeTimeoutSec =
      Number.isFinite(reqTimeoutSec) && reqTimeoutSec > 0 ? reqTimeoutSec : this.timeoutSeconds;
    const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.round(safeTimeoutSec * 1000)));
    const spawnBinary = resolveSpawnBinary(this.binary, context.repoRoot);
    const emitter = createRedactedStreamEmitter((log) => this.onOutput?.(log));

    return verifyPostFixChanges(
      context,
      options?.allowedPaths,
      timeoutMs,
      signal,
      async (workDir, runSignal) => {
        const env = editEnvironment(this.spec.env, this.spec.allowEnv);
        const child = spawn(spawnBinary, this.spec.fixArgs, {
          cwd: workDir,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: true,
        });
        if (!child.stdin || !child.stdout || !child.stderr) {
          killGroup(child);
          return { exitCode: 1, timedOut: false, cancelled: false, error: "Missing ACP stdio" };
        }

        let nextId = 1;
        let sessionId: string | undefined;
        let timedOut = false;
        let cancelled = false;
        let closed = false;
        let streamError: string | null = null;
        let stderrBuf = "";
        const pending = new Map<
          number,
          { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void }
        >();

        const failAll = (err: Error) => {
          for (const [, p] of pending) p.reject(err);
          pending.clear();
        };

        const send = (msg: Record<string, unknown>) => {
          const stdin = child.stdin;
          if (!stdin || stdin.destroyed || stdin.writableEnded || !stdin.writable) {
            failAll(new Error("ACP stdin closed"));
            return;
          }
          try {
            stdin.write(`${JSON.stringify(msg)}\n`);
          } catch (err) {
            failAll(err instanceof Error ? err : new Error(String(err)));
          }
        };
        const call = (method: string, params: Record<string, unknown>) =>
          new Promise<Record<string, unknown>>((resolveCall, rejectCall) => {
            const id = nextId++;
            pending.set(id, { resolve: resolveCall, reject: rejectCall });
            send({ jsonrpc: "2.0", id, method, params });
          });

        const timer = setTimeout(() => {
          timedOut = true;
          if (sessionId) send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
          killGroup(child);
          failAll(new Error("ACP agent timed out"));
        }, timeoutMs);

        const onAbort = () => {
          cancelled = true;
          if (sessionId) send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
          killGroup(child);
          failAll(new Error("Aborted"));
        };
        runSignal?.addEventListener("abort", onAbort, { once: true });

        child.stdin.on("error", (err) => failAll(err));
        child.stderr.on("data", (chunk: Buffer) => {
          if (stderrBuf.length < 4096) stderrBuf += chunk.toString("utf8");
        });
        child.on("error", (err) => failAll(err));
        const exitedPromise = new Promise<void>((resolveExit) => {
          child.once("close", (code) => {
            closed = true;
            failAll(new Error(`ACP server closed (exit ${code ?? -1})`));
            resolveExit();
          });
        });

        const handleLine = (line: string) => {
          if (!line.trim()) return;
          let msg: JsonRpcMessage;
          try {
            msg = JSON.parse(line) as JsonRpcMessage;
          } catch {
            return;
          }
          if (typeof msg.id === "number" && !msg.method && pending.has(msg.id)) {
            const p = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) p?.reject(new Error(redact(msg.error.message ?? "ACP RPC error")));
            else p?.resolve(msg.result ?? {});
            return;
          }
          if (msg.method === "session/update") {
            const text = extractSessionUpdateText(msg.params);
            if (text && this.onOutput) emitter.push(text);
          } else if (msg.method === "session/request_permission" && msg.id !== undefined) {
            // Fail-closed: reject interactive permission escalation over ACP.
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: { outcome: declinePermission(msg.params) },
            });
          } else if (msg.method && msg.id !== undefined) {
            // Reply to unsupported server-initiated requests so the peer does not stall until timeout.
            send({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32601, message: `Unsupported ACP client method: ${msg.method}` },
            });
          }
        };

        let lineBuf = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          lineBuf += chunk;
          let start = 0;
          let nl = lineBuf.indexOf("\n", start);
          while (nl >= 0) {
            const line = lineBuf.slice(start, nl);
            start = nl + 1;
            if (Buffer.byteLength(line) > MAX_ACP_LINE_BYTES) {
              lineBuf = "";
              killGroup(child);
              failAll(new Error("ACP stdout line exceeded 8 MiB"));
              return;
            }
            handleLine(line);
            nl = lineBuf.indexOf("\n", start);
          }
          if (start > 0) lineBuf = lineBuf.slice(start);
          if (Buffer.byteLength(lineBuf) > MAX_ACP_LINE_BYTES) {
            lineBuf = "";
            killGroup(child);
            failAll(new Error("ACP stdout line exceeded 8 MiB"));
          }
        });

        try {
          await call("initialize", {
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            clientInfo: { name: "pulse-agent", version: VERSION },
          });
          const created = await call("session/new", { cwd: workDir, mcpServers: [] });
          if (typeof created.sessionId !== "string" || !created.sessionId.trim()) {
            throw new Error("ACP session/new did not return a valid sessionId");
          }
          sessionId = created.sessionId;
          const promptRes = await call("session/prompt", {
            sessionId,
            prompt: [{ type: "text", text: prompt }],
          });
          if (promptRes.stopReason !== COMPLETED_STOP_REASON) {
            throw new Error(
              `ACP session stopped before completion: ${String(promptRes.stopReason ?? "missing stopReason")}`,
            );
          }
          emitter.flush();
          return { exitCode: 0, timedOut, cancelled, error: streamError };
        } catch (err) {
          streamError = redact(err instanceof Error ? err.message : String(err));
          return {
            exitCode: 1,
            timedOut,
            cancelled,
            error: streamError || redact(stderrBuf),
          };
        } finally {
          clearTimeout(timer);
          runSignal?.removeEventListener("abort", onAbort);
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
          killGroup(child);
          if (!closed) {
            await Promise.race([
              exitedPromise,
              new Promise<void>((resolveGrace) => {
                const grace = setTimeout(resolveGrace, CLOSE_GRACE_MS);
                grace.unref();
              }),
            ]);
          }
        }
      },
      options?.alreadyIsolated,
    );
  }
}
