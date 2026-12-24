// SPDX-License-Identifier: MIT
import { z } from "zod";
import { GenericCliDriver, renderArgs } from "./generic.js";
import { isBlockedOverrideEnvKey } from "./process.js";
import type { AgentDriver, AgentDriverSpec } from "./types.js";

export const AGENT_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const MAX_AGENT_TIMEOUT_SECONDS = 2_147_483;

function freezePreset(spec: AgentDriverSpec): AgentDriverSpec {
  return Object.freeze({
    ...spec,
    fixArgs: Object.freeze([...spec.fixArgs]) as unknown as string[],
    readOnlyArgs: Object.freeze([...spec.readOnlyArgs]) as unknown as string[],
    env: spec.env ? Object.freeze({ ...spec.env }) : undefined,
  });
}

const RAW_PRESETS: Record<string, AgentDriverSpec> = Object.assign(Object.create(null), {
  claude: freezePreset({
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
  }),
  codex: freezePreset({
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
  }),
  pi: freezePreset({
    name: "pi",
    binary: "pi",
    fixArgs: ["-p", "{prompt}"],
    readOnlyArgs: ["-p", "--no-tools", "{prompt}"],
    promptMode: "arg",
    outputParser: "plain",
    timeoutSeconds: 600,
  }),
  opencode: freezePreset({
    name: "opencode",
    binary: "opencode",
    fixArgs: ["run", "--archived", "{prompt}"],
    readOnlyArgs: ["run", "--agent", "plan", "--archived", "{prompt}"],
    promptMode: "arg",
    outputParser: "plain",
    timeoutSeconds: 600,
  }),
  omp: freezePreset({
    name: "omp",
    binary: "omp",
    fixArgs: ["-p", "{prompt}"],
    readOnlyArgs: ["-p", "--no-tools", "{prompt}"],
    promptMode: "arg",
    outputParser: "plain",
    timeoutSeconds: 600,
  }),
  gemini: freezePreset({
    name: "gemini",
    binary: "gemini",
    fixArgs: ["-p", "{prompt}", "--approval-mode", "auto_edit"],
    readOnlyArgs: ["-p", "{prompt}", "--sandbox"],
    promptMode: "arg",
    outputParser: "plain",
    timeoutSeconds: 600,
  }),
});

/** Built-in CLI coding agent presets. The sole location of built-in agent definitions. */
export const BUILTIN_PRESETS: Readonly<Record<string, AgentDriverSpec>> =
  Object.freeze(RAW_PRESETS);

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

export interface ResolveDriverOptions {
  /** Allow executing custom agents declared inside repository `.pulse.yml`. */
  trustRepoAgents?: boolean;
}

export const SafeBinarySchema = z
  .string()
  .transform((v) => v.trim())
  .refine((v) => v.length > 0 && !v.startsWith("-") && !v.includes("\0"), {
    message: "Invalid binary name",
  });

export const SafeTimeoutSecondsSchema = z.number().int().positive().max(MAX_AGENT_TIMEOUT_SECONDS);

export const SafeEnvMapSchema = z.record(z.string(), z.string()).superRefine((env, ctx) => {
  for (const key of Object.keys(env)) {
    if (isBlockedOverrideEnvKey(key)) {
      ctx.addIssue({
        code: "custom",
        path: [key],
        message: `Disallowed environment variable override: ${key}`,
      });
    }
  }
});

const InlineSpecSchema = z
  .object({
    name: z.string().regex(AGENT_NAME_PATTERN).optional(),
    binary: SafeBinarySchema,
    fix_args: z.array(z.string()).optional(),
    fixArgs: z.array(z.string()).optional(),
    read_only_args: z.array(z.string()).optional(),
    readOnlyArgs: z.array(z.string()).optional(),
    prompt_mode: z.enum(["arg", "stdin"]).optional(),
    promptMode: z.enum(["arg", "stdin"]).optional(),
    output_parser: z.enum(["plain", "claude-stream-json"]).optional(),
    outputParser: z.enum(["plain", "claude-stream-json"]).optional(),
    timeout_seconds: SafeTimeoutSecondsSchema.optional(),
    timeoutSeconds: SafeTimeoutSecondsSchema.optional(),
    env: SafeEnvMapSchema.optional(),
  })
  .strict();

export function listBuiltinAgents(): string[] {
  return Object.keys(BUILTIN_PRESETS);
}

export function listConfiguredAgents(config?: AgentRegistryConfig | null): string[] {
  const names = new Set(listBuiltinAgents());
  for (const name of Object.keys(config?.agents ?? {})) {
    if (!Object.hasOwn(BUILTIN_PRESETS, name)) names.add(name);
  }
  return [...names];
}

export function isValidAgentName(name: string): boolean {
  return AGENT_NAME_PATTERN.test(name);
}

export function isBuiltinAgent(name: string): boolean {
  return Object.hasOwn(BUILTIN_PRESETS, name);
}

export function isKnownAgent(name: string, config?: AgentRegistryConfig | null): boolean {
  return Object.hasOwn(BUILTIN_PRESETS, name) || Object.hasOwn(config?.agents ?? {}, name);
}

/** Tokenize a command template string without invoking a shell. Preserves empty quoted tokens. */
export function tokenizeCommand(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  let escaping = false;

  const flush = () => {
    if (hasToken) {
      tokens.push(current);
      current = "";
      hasToken = false;
    }
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i] ?? "";
    if (escaping) {
      current += ch;
      hasToken = true;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      hasToken = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (escaping || quote !== null) {
    throw new Error("Unterminated quote or escape in --agent-cmd");
  }
  flush();
  return tokens;
}

function parseJsonAgentCmd(trimmed: string, safeFallback: string): AgentDriverSpec {
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("Invalid JSON in --agent-cmd");
  }
  const res = InlineSpecSchema.safeParse(parsed);
  if (!res.success) {
    throw new Error(`Invalid --agent-cmd JSON: ${res.error.issues[0]?.message ?? "schema error"}`);
  }
  const d = res.data;
  const fixArgs = d.fixArgs ?? d.fix_args ?? [];
  const readOnlyArgs = d.readOnlyArgs ?? d.read_only_args ?? fixArgs;
  const hasPromptPlaceholder =
    fixArgs.some((a) => a.includes("{prompt}")) || readOnlyArgs.some((a) => a.includes("{prompt}"));
  return {
    name: d.name ?? safeFallback,
    binary: d.binary,
    fixArgs,
    readOnlyArgs,
    promptMode: d.promptMode ?? d.prompt_mode ?? (hasPromptPlaceholder ? "arg" : "stdin"),
    outputParser: d.outputParser ?? d.output_parser ?? "plain",
    timeoutSeconds: d.timeoutSeconds ?? d.timeout_seconds ?? 600,
    env: d.env,
  };
}

export function parseAgentCmd(raw: string, fallbackName = "custom"): AgentDriverSpec {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Empty --agent-cmd specification");
  const safeFallback = isValidAgentName(fallbackName) ? fallbackName : "custom";
  if (trimmed.startsWith("{")) {
    return parseJsonAgentCmd(trimmed, safeFallback);
  }
  const tokens = tokenizeCommand(trimmed);
  const [binary, ...args] = tokens;
  if (!binary || binary.startsWith("-") || binary.includes("\0")) {
    throw new Error("Invalid binary in --agent-cmd");
  }
  const hasPromptPlaceholder = args.some((a) => a.includes("{prompt}"));
  return {
    name: safeFallback,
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
  options: ResolveDriverOptions = {},
): AgentDriverSpec | null {
  if (agentCmd) {
    return parseAgentCmd(agentCmd, agentName || "custom");
  }
  if (!agentName) return null;
  // Built-in presets always take precedence so untrusted repo config cannot hijack them.
  if (Object.hasOwn(BUILTIN_PRESETS, agentName)) {
    return BUILTIN_PRESETS[agentName] ?? null;
  }
  if (
    options.trustRepoAgents !== false &&
    config?.agents &&
    Object.hasOwn(config.agents, agentName)
  ) {
    const custom = config.agents[agentName];
    if (custom) return fromCustomConfig(agentName, custom);
  }
  return null;
}

export function createDriver(
  agentName: string,
  config?: AgentRegistryConfig | null,
  agentCmd?: string,
  options: ResolveDriverOptions = {},
): AgentDriver | null {
  const spec = resolveDriverSpec(agentName, config, agentCmd, options);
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
  options: ResolveDriverOptions = { trustRepoAgents: false },
): ReadOnlyInvocation | null {
  const spec = resolveDriverSpec(agentName, config, agentCmd, options);
  if (!spec) return null;
  const { args, stdin } = renderArgs(
    spec.readOnlyArgs,
    { prompt, repoRoot },
    spec.promptMode ?? "arg",
  );
  return { binary: spec.binary, args, stdin, env: spec.env };
}
