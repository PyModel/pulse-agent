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

export function renderArgs(
  template: string[],
  vars: RenderVars,
  promptMode: "arg" | "stdin" = "arg",
): { args: string[]; stdin?: string } {
  let embeddedPrompt = false;
  const args = template.map((part) => {
    if (part.includes("{prompt}")) embeddedPrompt = true;
    return part
      .replaceAll("{prompt}", vars.prompt)
      .replaceAll("{repo}", vars.repoRoot)
      .replaceAll("{job}", vars.jobName ?? "");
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
  readonly spec: AgentDriverSpec;
  onOutput: ((log: string) => void) | null = null;

  constructor(spec: AgentDriverSpec) {
    this.spec = spec;
    this.name = spec.name;
    this.binary = spec.binary;
    this.timeoutSeconds = spec.timeoutSeconds ?? 600;
  }

  async fix(context: FixContext, signal?: AbortSignal): Promise<FixOutcome> {
    const prompt = buildPrompt(context);
    const { args, stdin } = renderArgs(
      this.spec.fixArgs,
      { prompt, repoRoot: context.repoRoot, jobName: context.jobName },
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

    const chunks: string[] = [];
    return invokeFixer(context, {
      binary: this.binary,
      timeoutSeconds: this.timeoutSeconds,
      args,
      stdin,
      extraEnv: this.spec.env,
      signal,
      onStdout: this.onOutput
        ? (chunk) => {
            chunks.push(chunk);
            this.onOutput?.(redact(chunks.join("")).slice(-2000));
          }
        : undefined,
    });
  }
}
