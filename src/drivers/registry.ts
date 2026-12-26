// SPDX-License-Identifier: MIT
import { z } from "zod";
import { runProcess } from "../core/executor.js";
import { redact, which } from "../util.js";
import { GenericCliDriver, injectModelArgs, renderArgs } from "./generic.js";
import {
  VALID_ENV_KEY_RE,
  editEnvironment,
  isBlockedOverrideEnvKey,
  registerTrustedEnvKeys,
} from "./process.js";
import type { AgentDriver, AgentDriverSpec, AgentPromptMode } from "./types.js";

export const AGENT_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const MAX_AGENT_TIMEOUT_SECONDS = 2_147_483;
const PROBE_TIMEOUT_MS = 3_000;

function freezePreset(spec: AgentDriverSpec): AgentDriverSpec {
  return Object.freeze({
    ...spec,
    fixArgs: Object.freeze([...spec.fixArgs]) as unknown as string[],
    readOnlyArgs: Object.freeze([...spec.readOnlyArgs]) as unknown as string[],
    env: spec.env ? Object.freeze({ ...spec.env }) : undefined,
    readOnlyEnv: spec.readOnlyEnv ? Object.freeze({ ...spec.readOnlyEnv }) : undefined,
    allowEnv: spec.allowEnv ? Object.freeze([...spec.allowEnv]) : undefined,
  });
}

const OPENCODE_READONLY_CONFIG = JSON.stringify({
  agent: { plan: { permission: { bash: "deny", edit: "deny" } } },
});

const RAW_PRESETS: Record<string, AgentDriverSpec> = Object.assign(Object.create(null), {
  claude: freezePreset({
    name: "claude",
    binary: "claude",
    fixArgs: [
      "-p",
      "--no-session-persistence",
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
      "--no-session-persistence",
      "--restricted",
      "--strict-mcp-config",
      "--tools",
      "",
      "--output-format",
      "text",
    ],
    promptMode: "stdin",
    readOnlyPromptMode: "stdin",
    outputParser: "claude-stream-json",
    timeoutSeconds: 600,
    modelFlag: "--model",
  }),
  codex: freezePreset({
    name: "codex",
    binary: "codex",
    fixArgs: [
      "exec",
      "--ephemeral",
      "--ignore-user-config",
      "--ignore-rules",
      "--sandbox",
      "workspace-write",
      "--web-search",
      "disabled",
      "-c",
      "sandbox_workspace_write.network_access=false",
      "-c",
      'approval_policy="never"',
      "--",
      "-",
    ],
    readOnlyArgs: [
      "exec",
      "--ephemeral",
      "--ignore-user-config",
      "--ignore-rules",
      "--sandbox",
      "read-only",
      "--web-search",
      "disabled",
      "-c",
      'approval_policy="never"',
      "--",
      "-",
    ],
    promptMode: "stdin",
    readOnlyPromptMode: "stdin",
    outputParser: "plain",
    timeoutSeconds: 600,
    modelFlag: "--model",
  }),
  pi: freezePreset({
    name: "pi",
    binary: "pi",
    fixArgs: [
      "-p",
      "--tools",
      "read,edit,write,grep,glob",
      "--no-extensions",
      "--no-mcp",
      "--no-session",
      "--",
      "{prompt}",
    ],
    readOnlyArgs: [
      "-p",
      "--no-tools",
      "--no-extensions",
      "--no-mcp",
      "--no-session",
      "--",
      "{prompt}",
    ],
    promptMode: "arg",
    readOnlyPromptMode: "arg",
    outputParser: "plain",
    timeoutSeconds: 600,
    modelFlag: "--model",
  }),
  opencode: freezePreset({
    name: "opencode",
    binary: "opencode",
    fixArgs: ["run", "--standalone", "--auto", "--archived", "--", "{prompt}"],
    readOnlyArgs: ["run", "--standalone", "--agent", "plan", "--archived", "--", "{prompt}"],
    promptMode: "arg",
    readOnlyPromptMode: "arg",
    outputParser: "plain",
    timeoutSeconds: 600,
    env: { OPENCODE_DISABLE_PROJECT_CONFIG: "1" },
    readOnlyEnv: {
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_CONFIG_CONTENT: OPENCODE_READONLY_CONFIG,
    },
    modelFlag: "--model",
  }),
  omp: freezePreset({
    name: "omp",
    binary: "omp",
    fixArgs: [
      "-p",
      "--no-tools",
      "--tools",
      "read,edit,write,grep,glob",
      "--no-extensions",
      "--no-skills",
      "--no-session",
      "--",
      "{prompt}",
    ],
    readOnlyArgs: [
      "-p",
      "--no-tools",
      "--no-extensions",
      "--no-skills",
      "--no-session",
      "--",
      "{prompt}",
    ],
    promptMode: "arg",
    readOnlyPromptMode: "arg",
    outputParser: "plain",
    timeoutSeconds: 600,
    modelFlag: "--model",
  }),
  gemini: freezePreset({
    name: "gemini",
    binary: "gemini",
    fixArgs: ["-p", "{prompt}", "--approval-mode", "auto_edit"],
    readOnlyArgs: ["-p", "{prompt}", "--approval-mode", "plan"],
    promptMode: "arg",
    readOnlyPromptMode: "arg",
    outputParser: "plain",
    timeoutSeconds: 600,
    allowEnv: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    modelFlag: "--model",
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
  /** Allow executing custom agents declared inside repository `.pulse.yml`. Defaults to `false`. */
  trustRepoAgents?: boolean;
  /** Optional model identifier injected when the resolved spec declares `modelFlag`. */
  model?: string;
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

const CustomAgentConfigSchema = z
  .object({
    binary: SafeBinarySchema,
    fix_args: z.array(z.string()).optional(),
    read_only_args: z.array(z.string()).optional(),
    prompt_mode: z.enum(["arg", "stdin"]).optional(),
    output_parser: z.enum(["plain", "claude-stream-json"]).optional(),
    timeout_seconds: SafeTimeoutSecondsSchema.optional(),
    env: SafeEnvMapSchema.optional(),
  })
  .strict();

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
    model_flag: z.string().optional(),
    modelFlag: z.string().optional(),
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

const DOUBLE_QUOTE_ESCAPABLE = new Set(['"', "\\", "$", "`"]);

function readDoubleQuoted(input: string, start: number): { text: string; nextIdx: number } {
  let text = "";
  for (let i = start; i < input.length; i++) {
    const ch = input[i] ?? "";
    if (ch === '"') return { text, nextIdx: i };
    if (ch === "\\") {
      const next = input[i + 1];
      if (next === undefined) throw new Error("Unterminated quote or escape in --agent-cmd");
      if (DOUBLE_QUOTE_ESCAPABLE.has(next)) {
        text += next;
        i++;
      } else {
        text += "\\";
      }
      continue;
    }
    text += ch;
  }
  throw new Error("Unterminated quote or escape in --agent-cmd");
}

function readSingleQuoted(input: string, start: number): { text: string; nextIdx: number } {
  const close = input.indexOf("'", start);
  if (close === -1) throw new Error("Unterminated quote or escape in --agent-cmd");
  return { text: input.slice(start, close), nextIdx: close };
}

function readUnquotedEscape(input: string, idx: number): { text: string; nextIdx: number } {
  const next = input[idx + 1];
  if (next === undefined) throw new Error("Unterminated quote or escape in --agent-cmd");
  return { text: next, nextIdx: idx + 1 };
}

function readTokenPiece(input: string, idx: number): { text: string; nextIdx: number } {
  const ch = input[idx] ?? "";
  if (ch === "'") return readSingleQuoted(input, idx + 1);
  if (ch === '"') return readDoubleQuoted(input, idx + 1);
  if (ch === "\\") return readUnquotedEscape(input, idx);
  return { text: ch, nextIdx: idx };
}

/**
 * Tokenize a command template string without invoking a shell.
 * Preserves empty quoted tokens and follows POSIX double-quote escape rules
 * (only `"`, `\`, `$`, and `` ` `` are escaped inside double quotes).
 */
export function tokenizeCommand(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let hasToken = false;

  const flush = () => {
    if (!hasToken) return;
    tokens.push(current);
    current = "";
    hasToken = false;
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i] ?? "";
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    const piece = readTokenPiece(input, i);
    current += piece.text;
    hasToken = true;
    i = piece.nextIdx;
  }
  flush();
  return tokens;
}

function inferPromptMode(args: string[], explicit?: AgentPromptMode): AgentPromptMode {
  if (explicit) return explicit;
  return args.some((a) => a.includes("{prompt}")) ? "arg" : "stdin";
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
  const explicitMode = d.promptMode ?? d.prompt_mode;
  return {
    name: d.name ?? safeFallback,
    binary: d.binary,
    fixArgs,
    readOnlyArgs,
    promptMode: inferPromptMode(fixArgs, explicitMode),
    readOnlyPromptMode: inferPromptMode(readOnlyArgs, explicitMode),
    outputParser: d.outputParser ?? d.output_parser ?? "plain",
    timeoutSeconds: d.timeoutSeconds ?? d.timeout_seconds ?? 600,
    env: d.env,
    modelFlag: d.modelFlag ?? d.model_flag,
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
  const [rawBinary, ...args] = tokens;
  const binary = rawBinary?.trim() ?? "";
  if (!binary || binary.startsWith("-") || binary.includes("\0")) {
    throw new Error("Invalid binary in --agent-cmd");
  }
  const mode = inferPromptMode(args);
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

function fromCustomConfig(name: string, cfg: CustomAgentConfig): AgentDriverSpec {
  if (!isValidAgentName(name)) {
    throw new Error(`Invalid custom agent name: ${name}`);
  }
  const res = CustomAgentConfigSchema.safeParse(cfg);
  if (!res.success) {
    throw new Error(
      `Invalid custom agent '${name}': ${res.error.issues[0]?.message ?? "schema error"}`,
    );
  }
  const d = res.data;
  const fixArgs = d.fix_args ?? [];
  const readOnlyArgs = d.read_only_args ?? fixArgs;
  return {
    name,
    binary: d.binary,
    fixArgs,
    readOnlyArgs,
    promptMode: inferPromptMode(fixArgs, d.prompt_mode),
    readOnlyPromptMode: inferPromptMode(readOnlyArgs, d.prompt_mode),
    outputParser: d.output_parser ?? "plain",
    timeoutSeconds: d.timeout_seconds ?? 600,
    env: d.env,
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
  // R77 [Option A]: Fail-closed library default; repo-defined agents require explicit opt-in.
  if (
    options.trustRepoAgents === true &&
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
  const mode =
    spec.readOnlyPromptMode ??
    spec.promptMode ??
    (spec.readOnlyArgs.some((a) => a.includes("{prompt}")) ? "arg" : "stdin");
  let { args, stdin } = renderArgs(spec.readOnlyArgs, { prompt, repoRoot }, mode);
  if (options.model && spec.modelFlag) {
    args = injectModelArgs(args, spec.modelFlag, options.model);
  }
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

/**
 * Probe whether an agent binary is available on PATH and executable, capturing its version
 * line using a short bounded `runProcess` timeout.
 */
export async function probeAgentBinary(
  binary: string,
  signal?: AbortSignal,
): Promise<AgentProbeResult> {
  const trimmed = binary.trim();
  if (!trimmed || trimmed !== binary || trimmed.startsWith("-") || trimmed.includes("\0")) {
    return { available: false };
  }
  if (signal?.aborted || !which(trimmed)) {
    return { available: false };
  }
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
      const rawLine = (res.stdout || res.stderr)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      const version = rawLine ? redact(rawLine).slice(0, 120) : undefined;
      return version ? { available: true, version } : { available: true };
    }
    return { available: true };
  } catch {
    return { available: false };
  }
}
