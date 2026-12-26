// SPDX-License-Identifier: MIT
import type { FixContext } from "../core/models.js";
import { redact } from "../util.js";
import { createClaudeStreamHandler } from "./claude-code.js";
import { invokeFixer } from "./process.js";
import { buildPrompt } from "./prompt.js";
import type { AgentDriver, AgentDriverSpec, DriverResult, FixOptions } from "./types.js";

export interface RenderVars {
  prompt: string;
  repoRoot: string;
  jobName?: string;
}

export interface RedactedStreamEmitter {
  push(chunk: string): void;
  flush(): void;
}

const PLACEHOLDER_RE = /\{(?:prompt|repo|job)\}/g;
const MAX_PLAIN_TAIL_CHARS = 8192;
const MAX_EMIT_CHARS = 2000;

export function renderArgs(
  template: string[],
  vars: RenderVars,
  promptMode: "arg" | "stdin" = "arg",
): { args: string[]; stdin?: string } {
  let embeddedPrompt = false;
  const args = template.map((part) => {
    if (part.includes("{prompt}")) embeddedPrompt = true;
    return part.replace(PLACEHOLDER_RE, (token) => {
      if (token === "{prompt}") return vars.prompt;
      if (token === "{repo}") return vars.repoRoot;
      return vars.jobName ?? "";
    });
  });
  if (promptMode === "stdin") {
    return { args, stdin: vars.prompt };
  }
  if (!embeddedPrompt) {
    return { args: [...args, vars.prompt] };
  }
  return { args };
}

/** Inject `[modelFlag, model]` safely before `--` (if present) or at the end of `args`. */
export function injectModelArgs(args: string[], modelFlag: string, model: string): string[] {
  const trimmed = model.trim();
  if (!trimmed || trimmed.startsWith("-") || /[\0\r\n]/.test(trimmed)) {
    throw new Error("Invalid model identifier");
  }
  const sepIdx = args.indexOf("--");
  if (sepIdx >= 0) {
    return [...args.slice(0, sepIdx), modelFlag, trimmed, ...args.slice(sepIdx)];
  }
  return [...args, modelFlag, trimmed];
}

/**
 * Overlap-safe line-buffered streaming redactor: holds incomplete trailing lines in a bounded
 * buffer until a newline or `flush()` arrives so secrets split across chunk boundaries are
 * never emitted raw to `onOutput`.
 */
export function createRedactedStreamEmitter(emit: (log: string) => void): RedactedStreamEmitter {
  let emittedTail = "";
  let pending = "";

  const appendAndEmit = (rawComplete: string) => {
    const clean = redact(rawComplete);
    emittedTail =
      emittedTail.length + clean.length > MAX_PLAIN_TAIL_CHARS
        ? (emittedTail + clean).slice(-MAX_PLAIN_TAIL_CHARS)
        : emittedTail + clean;
    emit(emittedTail.slice(-MAX_EMIT_CHARS));
  };

  return {
    push(chunk: string) {
      if (!chunk) return;
      pending += chunk;
      const lastNewline = pending.lastIndexOf("\n");
      if (lastNewline >= 0) {
        const complete = pending.slice(0, lastNewline + 1);
        pending = pending.slice(lastNewline + 1);
        appendAndEmit(complete);
      }
      if (pending.length > MAX_PLAIN_TAIL_CHARS) {
        pending = pending.slice(-MAX_PLAIN_TAIL_CHARS);
      }
    },
    flush() {
      if (!pending) return;
      const rest = pending;
      pending = "";
      appendAndEmit(rest);
    },
  };
}

export class GenericCliDriver implements AgentDriver {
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
    const prompt = buildPrompt(context, { retryDiff: options?.retryDiff });
    const promptMode =
      this.spec.promptMode ??
      (this.spec.fixArgs.some((a) => a.includes("{prompt}")) ? "arg" : "stdin");
    let { args, stdin } = renderArgs(
      this.spec.fixArgs,
      {
        prompt,
        repoRoot: context.repoRoot,
        jobName: context.jobName,
      },
      promptMode,
    );
    if (options?.model && this.spec.modelFlag) {
      args = injectModelArgs(args, this.spec.modelFlag, options.model);
    }

    const timeoutSeconds = options?.timeoutSeconds ?? this.timeoutSeconds;

    if (this.spec.outputParser === "claude-stream-json") {
      const stream = createClaudeStreamHandler((log) => this.onOutput?.(log));
      return invokeFixer(context, {
        binary: this.binary,
        timeoutSeconds,
        args,
        stdin,
        extraEnv: this.spec.env,
        allowEnv: this.spec.allowEnv,
        allowedPaths: options?.allowedPaths,
        model: options?.model,
        retryDiff: options?.retryDiff,
        signal,
        onStdout: stream.onStdout,
        finish: stream.finish,
        getStreamError: stream.getError,
        getCostUsd: stream.getCostUsd,
      });
    }

    const emitter = createRedactedStreamEmitter((log) => this.onOutput?.(log));
    return invokeFixer(context, {
      binary: this.binary,
      timeoutSeconds,
      args,
      stdin,
      extraEnv: this.spec.env,
      allowEnv: this.spec.allowEnv,
      allowedPaths: options?.allowedPaths,
      model: options?.model,
      retryDiff: options?.retryDiff,
      signal,
      onStdout: (chunk) => {
        if (!this.onOutput) return;
        emitter.push(chunk);
      },
      finish: () => {
        if (this.onOutput) emitter.flush();
        return "";
      },
      onFlush: () => {
        if (this.onOutput) emitter.flush();
      },
    });
  }
}
