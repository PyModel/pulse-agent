// SPDX-License-Identifier: MIT
import { z } from "zod";
import { GenericCliDriver, renderArgs } from "./generic.js";
import type { AgentDriver, AgentDriverSpec } from "./types.js";

export const AGENT_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

/** Built-in CLI coding agent presets. The sole location of built-in agent definitions. */
export const BUILTIN_PRESETS: Readonly<Record<string, AgentDriverSpec>> = Object.freeze({
  claude: {
    name: "claude",
    binary: "claude",
    fixArgs: [
      "-p",
      "{prompt}",
      "--restricted",
      "--strict-mcp-config",
      "--tools",
      "Read,Edit,Write,Glob,Grep",
      "--permission-mode",
      "acceptEdits",
      "--output-format",
      "stream-json",
      "--verbose",
    ],
    readOnlyArgs: [
      "-p",
      "{prompt}",
      "--restricted",
      "--strict-mcp-config",
      "--tools",
      "",
      "--output-format",
      "text",
    ],
    promptMode: "arg",
    outputParser: "claude-stream-json",
    timeoutSeconds: 600,
  },
  codex: {
    name: "codex",
    binary: "codex",
    fixArgs: [
      "exec",
      "--ephemeral",
      "--ignore-user-config",
      "--sandbox",
      "workspace-write",
      "--web-search",
      "disabled",
      "-c",
      "sandbox_workspace_write.network_access=false",
      "-c",
      'approval_policy="never"',
      "--",
      "{prompt}",
    ],
    readOnlyArgs: [
      "exec",
      "--ephemeral",
      "--ignore-user-config",
      "--sandbox",
      "read-only",
      "--web-search",
      "disabled",
      "-c",
      'approval_policy="never"',
      "--",
      "{prompt}",
    ],
    promptMode: "arg",
    outputParser: "plain",
    timeoutSeconds: 600,
  },
  pi: {
    name: "pi",
    binary: "pi",
    fixArgs: ["-p", "{prompt}"],
    readOnlyArgs: ["-p", "--no-tools", "{prompt}"],
    promptMode: "arg",
    outputParser: "plain",
    timeoutSeconds: 600,
  },
  opencode: {
    name: "opencode",
    binary: "opencode",
    fixArgs: ["run", "{prompt}"],
    readOnlyArgs: ["run", "{prompt}"],
    promptMode: "arg",
    outputParser: "plain",
    timeoutSeconds: 600,
  },
  omp: {
    name: "omp",
    binary: "omp",
    fixArgs: ["-p", "{prompt}"],
    readOnlyArgs: ["-p", "--no-tools", "{prompt}"],
    promptMode: "arg",
    outputParser: "plain",
    timeoutSeconds: 600,
  },
  gemini: {
    name: "gemini",
    binary: "gemini",
    fixArgs: ["-p", "{prompt}", "--approval-mode", "auto_edit"],
    readOnlyArgs: ["-p", "{prompt}", "--sandbox"],
    promptMode: "arg",
    outputParser: "plain",
    timeoutSeconds: 600,
  },
});

export interface CustomAgentConfig {
  binary: string;
  fix_args?: string[];
  read_only_args?: string[];
  prompt_mode?: "arg" | "stdin";
  output_parser?: "plain" | "claude-stream-json";
  timeout_seconds?: number;
  env?: Record<string, string>;
}

export interface AgentRegistryConfig {
  agents?: Record<string, CustomAgentConfig>;
}

const InlineSpecSchema = z
  .object({
    name: z.string().regex(AGENT_NAME_PATTERN).optional(),
    binary: z.string().min(1),
    fix_args: z.array(z.string()).optional(),
    fixArgs: z.array(z.string()).optional(),
    read_only_args: z.array(z.string()).optional(),
    readOnlyArgs: z.array(z.string()).optional(),
    prompt_mode: z.enum(["arg", "stdin"]).optional(),
    promptMode: z.enum(["arg", "stdin"]).optional(),
    output_parser: z.enum(["plain", "claude-stream-json"]).optional(),
    outputParser: z.enum(["plain", "claude-stream-json"]).optional(),
    timeout_seconds: z.number().int().positive().optional(),
    timeoutSeconds: z.number().int().positive().optional(),
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export function listBuiltinAgents(): string[] {
  return Object.keys(BUILTIN_PRESETS);
}

export function listConfiguredAgents(config?: AgentRegistryConfig | null): string[] {
  const names = new Set(listBuiltinAgents());
  for (const name of Object.keys(config?.agents ?? {})) {
    names.add(name);
  }
  return [...names];
}

export function isValidAgentName(name: string): boolean {
  return AGENT_NAME_PATTERN.test(name);
}

export function isKnownAgent(name: string, config?: AgentRegistryConfig | null): boolean {
  return Object.hasOwn(BUILTIN_PRESETS, name) || Object.hasOwn(config?.agents ?? {}, name);
}

/** Tokenize a command template string without invoking a shell. */
export function tokenizeCommand(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i] ?? "";
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (escaping || quote !== null) {
    throw new Error("Unterminated quote or escape in --agent-cmd");
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

export function parseAgentCmd(raw: string, fallbackName = "custom"): AgentDriverSpec {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Empty --agent-cmd specification");
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("Invalid JSON in --agent-cmd");
    }
    const res = InlineSpecSchema.safeParse(parsed);
    if (!res.success) {
      throw new Error(
        `Invalid --agent-cmd JSON: ${res.error.issues[0]?.message ?? "schema error"}`,
      );
    }
    const d = res.data;
    const fixArgs = d.fixArgs ?? d.fix_args ?? [];
    const readOnlyArgs = d.readOnlyArgs ?? d.read_only_args ?? fixArgs;
    const hasPromptPlaceholder =
      fixArgs.some((a) => a.includes("{prompt}")) ||
      readOnlyArgs.some((a) => a.includes("{prompt}"));
    return {
      name: d.name ?? fallbackName,
      binary: d.binary,
      fixArgs,
      readOnlyArgs,
      promptMode: d.promptMode ?? d.prompt_mode ?? (hasPromptPlaceholder ? "arg" : "stdin"),
      outputParser: d.outputParser ?? d.output_parser ?? "plain",
      timeoutSeconds: d.timeoutSeconds ?? d.timeout_seconds ?? 600,
      env: d.env,
    };
  }
  const tokens = tokenizeCommand(trimmed);
  const [binary, ...args] = tokens;
  if (!binary || binary.startsWith("-")) {
    throw new Error("Invalid binary in --agent-cmd");
  }
  const hasPromptPlaceholder = args.some((a) => a.includes("{prompt}"));
  return {
    name: isValidAgentName(fallbackName) ? fallbackName : "custom",
    binary,
    fixArgs: args,
    readOnlyArgs: args,
    promptMode: hasPromptPlaceholder ? "arg" : "stdin",
    outputParser: "plain",
    timeoutSeconds: 600,
  };
}

function fromCustomConfig(name: string, cfg: CustomAgentConfig): AgentDriverSpec {
  const fixArgs = cfg.fix_args ?? [];
  const readOnlyArgs = cfg.read_only_args ?? fixArgs;
  const hasPromptPlaceholder =
    fixArgs.some((a) => a.includes("{prompt}")) || readOnlyArgs.some((a) => a.includes("{prompt}"));
  return {
    name,
    binary: cfg.binary,
    fixArgs,
    readOnlyArgs,
    promptMode: cfg.prompt_mode ?? (hasPromptPlaceholder ? "arg" : "stdin"),
    outputParser: cfg.output_parser ?? "plain",
    timeoutSeconds: cfg.timeout_seconds ?? 600,
    env: cfg.env,
  };
}

export function resolveDriverSpec(
  agentName: string,
  config?: AgentRegistryConfig | null,
  agentCmd?: string,
): AgentDriverSpec | null {
  if (agentCmd) {
    return parseAgentCmd(agentCmd, agentName || "custom");
  }
  if (!agentName) return null;
  const custom = config?.agents?.[agentName];
  if (custom) return fromCustomConfig(agentName, custom);
  const builtin = BUILTIN_PRESETS[agentName];
  if (builtin) return builtin;
  return null;
}

export function createDriver(
  agentName: string,
  config?: AgentRegistryConfig | null,
  agentCmd?: string,
): AgentDriver | null {
  const spec = resolveDriverSpec(agentName, config, agentCmd);
  if (!spec) return null;
  return new GenericCliDriver(spec);
}

export interface ReadOnlyInvocation {
  binary: string;
  args: string[];
  stdin?: string;
  env?: Record<string, string>;
}

export function resolveReadOnlyInvocation(
  agentName: string,
  prompt: string,
  repoRoot: string,
  config?: AgentRegistryConfig | null,
  agentCmd?: string,
): ReadOnlyInvocation | null {
  const spec = resolveDriverSpec(agentName, config, agentCmd);
  if (!spec) return null;
  const { args, stdin } = renderArgs(
    spec.readOnlyArgs,
    { prompt, repoRoot },
    spec.promptMode ?? "arg",
  );
  return { binary: spec.binary, args, stdin, env: spec.env };
}
