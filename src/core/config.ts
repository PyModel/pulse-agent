// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { AGENT_NAME_PATTERN, isKnownAgent, listBuiltinAgents } from "../drivers/registry.js";

const CustomAgentSchema = z
  .object({
    binary: z.string().min(1),
    fix_args: z.array(z.string()).optional(),
    read_only_args: z.array(z.string()).optional(),
    prompt_mode: z.enum(["arg", "stdin"]).optional(),
    output_parser: z.enum(["plain", "claude-stream-json"]).optional(),
    timeout_seconds: z.number().int().positive().optional(),
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict();

const ConfigSchema = z
  .object({
    agent: z.string().regex(AGENT_NAME_PATTERN).optional(),
    agents: z.record(z.string().regex(AGENT_NAME_PATTERN), CustomAgentSchema).optional(),
    max_attempts: z.number().int().positive().optional(),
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
    if (!existsSync(path)) continue;

    let raw: string;
    try {
      raw = readFileSync(path, "utf-8");
    } catch (err) {
      throw new ConfigError(`Failed to read ${name}: ${(err as Error).message}`);
    }

    let parsed: unknown;
    try {
      parsed = parseYaml(raw);
    } catch (err) {
      throw new ConfigError(`Invalid YAML in ${name}: ${(err as Error).message}`);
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
