// SPDX-License-Identifier: MIT
// Agent Client Protocol (ACP) stdio JSON-RPC 2.0 driver.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { FixContext } from "../core/models.js";
import { redact, which } from "../util.js";
import { createRedactedStreamEmitter } from "./generic.js";
import { editEnvironment, verifyPostFixChanges } from "./process.js";
import { buildPrompt } from "./prompt.js";
import type { AgentDriver, AgentDriverSpec, DriverResult, FixOptions } from "./types.js";

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined || pid <= 1) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Process group already gone.
  }
}

function extractSessionUpdateText(params: Record<string, unknown> | undefined): string {
  const update = params?.update as Record<string, unknown> | undefined;
  const content = update?.content as Record<string, unknown> | undefined;
  if (typeof content?.text === "string") return content.text;
  if (typeof params?.text === "string") return params.text;
  return "";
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
    const timeoutMs = (options?.timeoutSeconds ?? this.timeoutSeconds) * 1000;
    const emitter = createRedactedStreamEmitter((log) => this.onOutput?.(log));

    return verifyPostFixChanges(
      context,
      options?.allowedPaths,
      timeoutMs,
      signal,
      async (workDir, runSignal) => {
        const env = editEnvironment(this.spec.env, this.spec.allowEnv);
        const child = spawn(this.binary, this.spec.fixArgs, {
          cwd: workDir,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: true,
        });
        if (!child.stdin || !child.stdout || !child.stderr) {
          killGroup(child.pid);
          return { exitCode: 1, timedOut: false, cancelled: false, error: "Missing ACP stdio" };
        }

        let nextId = 1;
        let sessionId: string | undefined;
        let timedOut = false;
        let cancelled = false;
        let streamError: string | null = null;
        let stderrBuf = "";
        const pending = new Map<
          number,
          { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void }
        >();

        const send = (msg: Record<string, unknown>) => {
          if (!child.stdin?.destroyed) child.stdin?.write(`${JSON.stringify(msg)}\n`);
        };
        const call = (method: string, params: Record<string, unknown>) =>
          new Promise<Record<string, unknown>>((resolveCall, rejectCall) => {
            const id = nextId++;
            pending.set(id, { resolve: resolveCall, reject: rejectCall });
            send({ jsonrpc: "2.0", id, method, params });
          });

        const failAll = (err: Error) => {
          for (const [, p] of pending) p.reject(err);
          pending.clear();
        };

        const timer = setTimeout(() => {
          timedOut = true;
          if (sessionId) send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
          killGroup(child.pid);
          failAll(new Error("ACP agent timed out"));
        }, timeoutMs);

        const onAbort = () => {
          cancelled = true;
          if (sessionId) send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
          killGroup(child.pid);
          failAll(new Error("Aborted"));
        };
        runSignal?.addEventListener("abort", onAbort, { once: true });

        child.stderr.on("data", (chunk: Buffer) => {
          if (stderrBuf.length < 4096) stderrBuf += chunk.toString("utf8");
        });
        child.on("error", (err) => failAll(err));
        child.on("close", (code) => {
          failAll(new Error(`ACP server closed (exit ${code ?? -1})`));
        });

        const rl = createInterface({ input: child.stdout });
        rl.on("line", (line) => {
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
              result: { outcome: { outcome: "cancelled" } },
            });
          }
        });

        try {
          await call("initialize", {
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            clientInfo: { name: "pulse-agent", version: "0.1.0" },
          });
          const created = await call("session/new", { cwd: workDir, mcpServers: [] });
          sessionId = typeof created.sessionId === "string" ? created.sessionId : "default";
          await call("session/prompt", {
            sessionId,
            prompt: [{ type: "text", text: prompt }],
          });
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
          rl.close();
          child.stdin.end();
          killGroup(child.pid);
        }
      },
    );
  }
}
