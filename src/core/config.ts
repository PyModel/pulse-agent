// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  AGENT_NAME_PATTERN,
  SafeBinarySchema,
  SafeEnvMapSchema,
  SafeTimeoutSecondsSchema,
  isBuiltinAgent,
  isKnownAgent,
  listBuiltinAgents,
} from "../drivers/registry.js";
import { redact } from "../util.js";
import { assertContainedRegularFile, readBoundedFile } from "./fs-guard.js";

const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_ATTEMPTS_LIMIT = 20;

const CustomAgentSchema = z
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

const ConfigSchema = z
  .object({
    agent: z.string().regex(AGENT_NAME_PATTERN).optional(),
    agents: z.record(z.string().regex(AGENT_NAME_PATTERN), CustomAgentSchema).optional(),
    max_attempts: z.number().int().min(1).max(MAX_ATTEMPTS_LIMIT).optional(),
    push: z.boolean().optional(),
    jobs: z
      .object({
        include: z.array(z.string()).optional(),
        exclude: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
    classification: z.enum(["llm", "none"]).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.agents) {
      for (const name of Object.keys(data.agents)) {
        if (isBuiltinAgent(name)) {
          ctx.addIssue({
            code: "custom",
            path: ["agents", name],
            message: `Cannot override built-in agent preset '${name}' in repository config`,
          });
        }
      }
    }
    if (data.agent && !isKnownAgent(data.agent, data)) {
      ctx.addIssue({
        code: "custom",
        path: ["agent"],
        message: `Unknown agent '${data.agent}'. Use a built-in preset (${listBuiltinAgents().join(", ")}) or define it under 'agents'`,
      });
    }
  });

/** User-facing configuration loaded from `.pulse.yml`. All fields optional. */
export type PulseConfig = z.infer<typeof ConfigSchema>;

/** Thrown when `.pulse.yml` exists but cannot be read or parsed. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const CONFIG_FILENAMES = [".pulse.yml", ".pulse.yaml"];

/** Load and validate `.pulse.yml` from the given repo root. Returns `null` if no config file exists. */
export function loadConfig(repoRoot: string): PulseConfig | null {
  for (const name of CONFIG_FILENAMES) {
    const path = join(repoRoot, name);
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st) continue;

    let raw: string;
    try {
      const real = assertContainedRegularFile(repoRoot, path);
      raw = readBoundedFile(real, MAX_CONFIG_BYTES);
    } catch (err) {
      throw new ConfigError(`Failed to read ${name}: ${redact((err as Error).message)}`);
    }

    let parsed: unknown;
    try {
      parsed = parseYaml(raw, { merge: true, prettyErrors: false });
    } catch (err) {
      throw new ConfigError(`Invalid YAML in ${name}: ${redact((err as Error).message)}`);
    }

    if (parsed === null || parsed === undefined) return {};

    const result = ConfigSchema.safeParse(parsed);
    if (!result.success) {
      const issues = result.error.issues
        .map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("\n");
      throw new ConfigError(`Invalid ${name}:\n${issues}`);
    }

    return result.data;
  }
  return null;
}
