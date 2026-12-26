// SPDX-License-Identifier: MIT
import { z } from "zod";
import { runProcess } from "../core/executor.js";
import { redact, which } from "../util.js";
import { AcpDriver } from "./acp.js";
import { GenericCliDriver, injectModelArgs, renderArgs } from "./generic.js";
import {
  VALID_ENV_KEY_RE,
  editEnvironment,
  isBlockedOverrideEnvKey,
  registerTrustedEnvKeys,
} from "./process.js";
import type { AgentDriver, AgentDriverSpec, AgentPromptMode, AgentProtocol } from "./types.js";

export const AGENT_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const MAX_AGENT_TIMEOUT_SECONDS = 2_147_483;
const PROBE_TIMEOUT_MS = 3_000;

const OPENCODE_READONLY_CONFIG = JSON.stringify({
  agent: { plan: { permission: { bash: "deny", edit: "deny" } } },
});

function definePreset(
  name: string,
  spec: Omit<AgentDriverSpec, "name" | "binary" | "outputParser" | "timeoutSeconds" | "modelFlag"> &
    Partial<Pick<AgentDriverSpec, "binary" | "outputParser" | "timeoutSeconds" | "modelFlag">>,
): AgentDriverSpec {
  const full: AgentDriverSpec = {
    name,
    binary: spec.binary ?? name,
    outputParser: spec.outputParser ?? "plain",
    timeoutSeconds: spec.timeoutSeconds ?? 600,
    modelFlag: spec.modelFlag ?? "--model",
    ...spec,
  };
  return Object.freeze({
    ...full,
    fixArgs: Object.freeze([...full.fixArgs]) as unknown as string[],
    readOnlyArgs: Object.freeze([...full.readOnlyArgs]) as unknown as string[],
    env: full.env ? Object.freeze({ ...full.env }) : undefined,
    readOnlyEnv: full.readOnlyEnv ? Object.freeze({ ...full.readOnlyEnv }) : undefined,
    allowEnv: full.allowEnv ? Object.freeze([...full.allowEnv]) : undefined,
  });
}

const CLAUDE_BASE = ["-p", "--no-session-persistence", "--restricted", "--strict-mcp-config"];
const CODEX_BASE = ["exec", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--sandbox"];
const PI_HARDENING = [
  "--no-extensions",
  "--no-mcp",
  "--no-skills",
  "--no-context-files",
  "--no-prompt-templates",
  "--no-approve",
  "--no-session",
  "--",
  "{prompt}",
];
const OMP_HARDENING = ["--no-extensions", "--no-skills", "--no-session", "--", "{prompt}"];
const AGY_BASE = ["-p", "--sandbox", "--mode"];
const AGY_TAIL = ["--disable-slash-commands", "--no-server", "--output-format", "text"];

const RAW_PRESETS: Record<string, AgentDriverSpec> = Object.assign(Object.create(null), {
  claude: definePreset("claude", {
    fixArgs: [
      ...CLAUDE_BASE,
      "--tools",
      "Read,Edit,Write,Glob,Grep",
      "--permission-mode",
      "acceptEdits",
      "--output-format",
      "stream-json",
      "--verbose",
    ],
    readOnlyArgs: [...CLAUDE_BASE, "--tools", "", "--output-format", "text"],
    promptMode: "stdin",
    readOnlyPromptMode: "stdin",
    outputParser: "claude-stream-json",
  }),
  codex: definePreset("codex", {
    fixArgs: [...CODEX_BASE, "workspace-write", "--", "-"],
    readOnlyArgs: [...CODEX_BASE, "read-only", "--", "-"],
    promptMode: "stdin",
    readOnlyPromptMode: "stdin",
  }),
  pi: definePreset("pi", {
    fixArgs: ["-p", "--tools", "read,edit,write,grep,glob", ...PI_HARDENING],
    readOnlyArgs: ["-p", "--no-tools", ...PI_HARDENING],
    promptMode: "arg",
    readOnlyPromptMode: "arg",
  }),
  opencode: definePreset("opencode", {
    fixArgs: ["run", "--standalone", "--auto", "--archived", "--", "{prompt}"],
    readOnlyArgs: ["run", "--standalone", "--agent", "plan", "--archived", "--", "{prompt}"],
    promptMode: "arg",
    readOnlyPromptMode: "arg",
    env: { OPENCODE_DISABLE_PROJECT_CONFIG: "1" },
    readOnlyEnv: {
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_CONFIG_CONTENT: OPENCODE_READONLY_CONFIG,
    },
  }),
  omp: definePreset("omp", {
    fixArgs: ["-p", "--no-tools", "--tools", "read,edit,write,grep,glob", ...OMP_HARDENING],
    readOnlyArgs: ["-p", "--no-tools", ...OMP_HARDENING],
    promptMode: "arg",
    readOnlyPromptMode: "arg",
  }),
  gemini: definePreset("gemini", {
    fixArgs: ["-p", "{prompt}", "--approval-mode", "auto_edit"],
    readOnlyArgs: ["-p", "{prompt}", "--approval-mode", "plan"],
    promptMode: "arg",
    readOnlyPromptMode: "arg",
    allowEnv: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  }),
  agy: definePreset("agy", {
    fixArgs: [...AGY_BASE, "accept-edits", ...AGY_TAIL],
    readOnlyArgs: [...AGY_BASE, "plan", ...AGY_TAIL],
    promptMode: "stdin",
    readOnlyPromptMode: "stdin",
  }),
  acp: definePreset("acp", {
    binary: "agy",
    protocol: "acp",
    fixArgs: ["acp", "--stdio", "--sandbox"],
    readOnlyArgs: [...AGY_BASE, "plan", ...AGY_TAIL],
    promptMode: "stdin",
    readOnlyPromptMode: "stdin",
  }),
});

/** Built-in CLI and ACP coding agent presets. The sole location of built-in agent definitions. */
export const BUILTIN_PRESETS: Readonly<Record<string, AgentDriverSpec>> =
  Object.freeze(RAW_PRESETS);

export interface CustomAgentConfig {
  binary: string;
  protocol?: AgentProtocol;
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
  trustRepoAgents?: boolean;
  model?: string;
}

const SafeBinarySchema = z
  .string()
  .transform((v) => v.trim())
  .refine((v) => v.length > 0 && !v.startsWith("-") && !v.includes("\0"), {
    message: "Invalid binary name",
  });

const SafeTimeoutSecondsSchema = z.number().int().positive().max(MAX_AGENT_TIMEOUT_SECONDS);

const SafeEnvMapSchema = z.record(z.string(), z.string()).superRefine((env, ctx) => {
  for (const key of Object.keys(env)) {
    if (!VALID_ENV_KEY_RE.test(key)) {
      ctx.addIssue({
        code: "custom",
        path: [key],
        message: `Invalid environment variable name: ${key}`,
      });
    } else if (isBlockedOverrideEnvKey(key)) {
      ctx.addIssue({
        code: "custom",
        path: [key],
        message: `Disallowed environment variable override: ${key}`,
      });
    }
  }
});

const protocolSchema = z.enum(["cli", "acp"]).optional();
const promptModeSchema = z.enum(["arg", "stdin"]).optional();
const outputParserSchema = z.enum(["plain", "claude-stream-json"]).optional();

export const CustomAgentConfigSchema = z
  .object({
    binary: SafeBinarySchema,
    protocol: protocolSchema,
    fix_args: z.array(z.string()).optional(),
    read_only_args: z.array(z.string()).optional(),
    prompt_mode: promptModeSchema,
    output_parser: outputParserSchema,
    timeout_seconds: SafeTimeoutSecondsSchema.optional(),
    env: SafeEnvMapSchema.optional(),
  })
  .strict();

const InlineSpecSchema = CustomAgentConfigSchema.extend({
  name: z.string().regex(AGENT_NAME_PATTERN).optional(),
  fixArgs: z.array(z.string()).optional(),
  readOnlyArgs: z.array(z.string()).optional(),
  promptMode: promptModeSchema,
  outputParser: outputParserSchema,
  timeoutSeconds: SafeTimeoutSecondsSchema.optional(),
  model_flag: z.string().optional(),
  modelFlag: z.string().optional(),
}).strict();

export const listBuiltinAgents = (): string[] => Object.keys(BUILTIN_PRESETS);

export function listConfiguredAgents(config?: AgentRegistryConfig | null): string[] {
  const names = new Set(listBuiltinAgents());
  for (const name of Object.keys(config?.agents ?? {})) {
    if (!Object.hasOwn(BUILTIN_PRESETS, name)) names.add(name);
  }
  return [...names];
}

export const isValidAgentName = (name: string): boolean => AGENT_NAME_PATTERN.test(name);
export const isBuiltinAgent = (name: string): boolean => Object.hasOwn(BUILTIN_PRESETS, name);
export const isKnownAgent = (name: string, config?: AgentRegistryConfig | null): boolean =>
  Object.hasOwn(BUILTIN_PRESETS, name) || Object.hasOwn(config?.agents ?? {}, name);

const DQ_ESCAPE = new Set(['"', "\\", "$", "`"]);

export function tokenizeCommand(input: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let has = false;
  const flush = () => {
    if (!has) return;
    tokens.push(cur);
    cur = "";
    has = false;
  };
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] ?? "";
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    has = true;
    if (ch === "'") {
      const end = input.indexOf("'", i + 1);
      if (end === -1) throw new Error("Unterminated quote or escape in --agent-cmd");
      cur += input.slice(i + 1, end);
      i = end;
    } else if (ch === '"') {
      let closed = false;
      for (i++; i < input.length; i++) {
        const c = input[i] ?? "";
        if (c === '"') {
          closed = true;
          break;
        }
        if (c === "\\") {
          const next = input[i + 1];
          if (next === undefined) throw new Error("Unterminated quote or escape in --agent-cmd");
          if (DQ_ESCAPE.has(next)) {
            cur += next;
            i++;
          } else cur += "\\";
        } else cur += c;
      }
      if (!closed) throw new Error("Unterminated quote or escape in --agent-cmd");
    } else if (ch === "\\") {
      const next = input[i + 1];
      if (next === undefined) throw new Error("Unterminated quote or escape in --agent-cmd");
      cur += next;
      i++;
    } else cur += ch;
  }
  flush();
  return tokens;
}

const inferMode = (args: string[], explicit?: AgentPromptMode): AgentPromptMode =>
  explicit ?? (args.some((a) => a.includes("{prompt}")) ? "arg" : "stdin");

export function parseAgentCmd(raw: string, fallbackName = "custom"): AgentDriverSpec {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Empty --agent-cmd specification");
  const safeFallback = isValidAgentName(fallbackName) ? fallbackName : "custom";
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
    const readOnlyArgs =
      d.readOnlyArgs ?? d.read_only_args ?? (d.protocol === "acp" ? [] : fixArgs);
    const explicit = d.promptMode ?? d.prompt_mode;
    return {
      name: d.name ?? safeFallback,
      binary: d.binary,
      protocol: d.protocol,
      fixArgs,
      readOnlyArgs,
      promptMode: inferMode(fixArgs, explicit),
      readOnlyPromptMode: inferMode(readOnlyArgs, explicit),
      outputParser: d.outputParser ?? d.output_parser ?? "plain",
      timeoutSeconds: d.timeoutSeconds ?? d.timeout_seconds ?? 600,
      env: d.env,
      modelFlag: d.modelFlag ?? d.model_flag,
    };
  }
  const [rawBinary, ...args] = tokenizeCommand(trimmed);
  const binary = rawBinary?.trim() ?? "";
  if (!binary || binary.startsWith("-") || binary.includes("\0")) {
    throw new Error("Invalid binary in --agent-cmd");
  }
  const mode = inferMode(args);
  return {
    name: safeFallback,
    binary,
    fixArgs: args,
    readOnlyArgs: args,
    promptMode: mode,
    readOnlyPromptMode: mode,
    outputParser: "plain",
    timeoutSeconds: 600,
  };
}

export function resolveDriverSpec(
  agentName: string,
  config?: AgentRegistryConfig | null,
  agentCmd?: string,
  options: ResolveDriverOptions = {},
): AgentDriverSpec | null {
  if (agentCmd) return parseAgentCmd(agentCmd, agentName || "custom");
  if (!agentName) return null;
  if (Object.hasOwn(BUILTIN_PRESETS, agentName)) return BUILTIN_PRESETS[agentName] ?? null;
  if (
    options.trustRepoAgents !== true ||
    !config?.agents ||
    !Object.hasOwn(config.agents, agentName)
  ) {
    return null;
  }
  const custom = config.agents[agentName];
  if (!custom) return null;
  if (!isValidAgentName(agentName)) throw new Error(`Invalid custom agent name: ${agentName}`);
  const res = CustomAgentConfigSchema.safeParse(custom);
  if (!res.success) {
    throw new Error(
      `Invalid custom agent '${agentName}': ${res.error.issues[0]?.message ?? "schema error"}`,
    );
  }
  const d = res.data;
  const fixArgs = d.fix_args ?? [];
  const readOnlyArgs = d.read_only_args ?? (d.protocol === "acp" ? [] : fixArgs);
  return {
    name: agentName,
    binary: d.binary,
    protocol: d.protocol,
    fixArgs,
    readOnlyArgs,
    promptMode: inferMode(fixArgs, d.prompt_mode),
    readOnlyPromptMode: inferMode(readOnlyArgs, d.prompt_mode),
    outputParser: d.output_parser ?? "plain",
    timeoutSeconds: d.timeout_seconds ?? 600,
    env: d.env,
  };
}

export function createDriver(
  agentName: string,
  config?: AgentRegistryConfig | null,
  agentCmd?: string,
  options: ResolveDriverOptions = {},
): AgentDriver | null {
  const spec = resolveDriverSpec(agentName, config, agentCmd, options);
  if (!spec) return null;
  return spec.protocol === "acp" ? new AcpDriver(spec) : new GenericCliDriver(spec);
}

export interface ReadOnlyInvocation {
  binary: string;
  args: string[];
  stdin?: string;
  env?: Record<string, string>;
  allowEnv?: readonly string[];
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
  if (spec.protocol === "acp" && spec.readOnlyArgs.length === 0) return null;
  const mode = spec.readOnlyPromptMode ?? inferMode(spec.readOnlyArgs, spec.promptMode);
  let { args, stdin } = renderArgs(spec.readOnlyArgs, { prompt, repoRoot }, mode);
  if (options.model && spec.modelFlag) args = injectModelArgs(args, spec.modelFlag, options.model);
  let env: Record<string, string> | undefined;
  if (spec.env || spec.readOnlyEnv) {
    env = { ...spec.env, ...spec.readOnlyEnv };
    if (isBuiltinAgent(spec.name) && spec.readOnlyEnv) {
      registerTrustedEnvKeys(env, Object.keys(spec.readOnlyEnv));
    }
  }
  return { binary: spec.binary, args, stdin, env, allowEnv: spec.allowEnv };
}

export interface AgentProbeResult {
  available: boolean;
  version?: string;
}

export async function probeAgentBinary(
  binary: string,
  signal?: AbortSignal,
): Promise<AgentProbeResult> {
  const trimmed = binary.trim();
  if (!trimmed || trimmed !== binary || trimmed.startsWith("-") || trimmed.includes("\0")) {
    return { available: false };
  }
  if (signal?.aborted || !which(trimmed)) return { available: false };
  try {
    const res = await runProcess(trimmed, ["--version"], {
      cwd: process.cwd(),
      env: editEnvironment(),
      timeoutMs: PROBE_TIMEOUT_MS,
      signal,
    });
    if (res.cancelled || res.timedOut || res.exitCode === 126 || res.exitCode === 127) {
      return { available: false };
    }
    if (res.exitCode === 0) {
      const line = (res.stdout || res.stderr)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean);
      const version = line ? redact(line).slice(0, 120) : undefined;
      return version ? { available: true, version } : { available: true };
    }
    return { available: true };
  } catch {
    return { available: false };
  }
}
