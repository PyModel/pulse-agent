// SPDX-License-Identifier: MIT
import type { FixContext, FixOutcome } from "../core/models.js";
import { redact } from "../util.js";
import { createClaudeStreamHandler } from "./claude-code.js";
import { invokeFixer } from "./process.js";
import { buildPrompt } from "./prompt.js";
import type { AgentDriver, AgentDriverSpec } from "./types.js";

export interface RenderVars {
  prompt: string;
  repoRoot: string;
  jobName?: string;
}

const PLACEHOLDER_RE = /\{(?:prompt|repo|job)\}/g;
const MAX_PLAIN_TAIL_CHARS = 8192;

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

  async fix(context: FixContext, signal?: AbortSignal): Promise<FixOutcome> {
    const prompt = buildPrompt(context);
    const { args, stdin } = renderArgs(
      this.spec.fixArgs,
      {
        prompt,
        repoRoot: context.repoRoot,
        jobName: context.jobName,
      },
      this.spec.promptMode ?? "arg",
    );

    if (this.spec.outputParser === "claude-stream-json") {
      const stream = createClaudeStreamHandler((log) => this.onOutput?.(log));
      return invokeFixer(context, {
        binary: this.binary,
        timeoutSeconds: this.timeoutSeconds,
        args,
        stdin,
        extraEnv: this.spec.env,
        signal,
        onStdout: stream.onStdout,
        finish: stream.finish,
      });
    }

    let tail = "";
    return invokeFixer(context, {
      binary: this.binary,
      timeoutSeconds: this.timeoutSeconds,
      args,
      stdin,
      extraEnv: this.spec.env,
      signal,
      onStdout: (chunk) => {
        if (!this.onOutput) return;
        tail =
          tail.length + chunk.length > MAX_PLAIN_TAIL_CHARS
            ? (tail + chunk).slice(-MAX_PLAIN_TAIL_CHARS)
            : tail + chunk;
        this.onOutput(redact(tail).slice(-2000));
      },
    });
  }
}
