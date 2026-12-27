// SPDX-License-Identifier: MIT
// Repository settings for `pulse steward`, always read from the default branch.
import { hasShellCommand } from "../util.js";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const login = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,99}(?:\[bot\])?$/);
/** Accepts `renovate[bot]` and the `bot:renovate` form that Claude PR Steward uses. */
const bot = z
  .string()
  .transform((name) => name.replace(/^bot:(.+)$/, "$1[bot]"))
  .pipe(login.refine((name) => name.endsWith("[bot]"), "Expected a login that ends in [bot]"));
const command = z.string().max(2000).refine(hasShellCommand, "Expected a command");

export const StewardConfigSchema = z
  .object({
    /** Which pull requests it starts on without being asked. */
    start: z.enum(["off", "manual", "on", "on-with-drafts"]).default("manual"),
    /** Only these authors, or everyone with write access when empty. */
    authors: z.array(login).max(200).default([]),
    exclude_authors: z.array(login).max(200).default([]),
    /** Bots trusted as much as a teammate with write access. */
    bot_authors: z.array(bot).max(20).default([]),
    allow_auto_merge: z.boolean().default(false),
    max_usd_per_pr: z.number().positive().max(1000).default(10),
    max_rounds_per_pr: z.number().int().min(1).max(100).default(10),
    checks: z.boolean().default(true),
    bot_findings: z.boolean().default(true),
    reviewer_comments: z.boolean().default(true),
    reply_and_resolve: z.boolean().default(false),
    update_branch: z.enum(["behind", "conflicts", "never"]).default("conflicts"),
    mute: z.boolean().default(false),
    /** Shell commands that prepare and test the checkout before a push. They run the PR's code. */
    setup: z.array(command).max(20).default([]),
    verify: z.array(command).max(20).default([]),
    /** The command that rebuilds each generated file, such as a lockfile, after a conflict. */
    regenerate: z.record(z.string().min(1), command).default({}),
  })
  .strict();

export type StewardConfig = z.infer<typeof StewardConfigSchema>;

const MAX_INSTRUCTIONS_CHARS = 20_000;
export const INSTRUCTION_FILES = [
  ".claude/skills/steward/SKILL.md",
  "AGENTS.md",
  "CLAUDE.md",
] as const;

export interface RepositoryFiles {
  config: string | null;
  instructions: Partial<Record<(typeof INSTRUCTION_FILES)[number], string | null>>;
}

function yamlObject(text: string, source: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = parseYaml(text, { prettyErrors: false });
  } catch {
    throw new Error(`Invalid YAML in ${source} on the default branch`);
  }
  if (value === null || value === undefined) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid ${source}`);
  return value as Record<string, unknown>;
}

function stewardBlock(text: string | null | undefined, source: string): object {
  const block = text ? yamlObject(text, source).steward : undefined;
  if (block === undefined) return {};
  if (block !== null && typeof block === "object" && !Array.isArray(block)) return block;
  // Ignoring `steward: false` could leave Steward on.
  throw new Error(`Expected settings under steward in ${source} on the default branch`);
}

/** `.pulse.yml` wins over the `steward:` block in the skill file, key by key. */
export function readStewardConfig(files: RepositoryFiles): {
  config: StewardConfig;
  instructions: string;
} {
  const skillFile = INSTRUCTION_FILES[0];
  const skill = files.instructions[skillFile] ?? "";
  const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(skill);
  const merged = {
    ...stewardBlock(frontMatter?.[1], skillFile),
    ...stewardBlock(files.config, ".pulse.yml"),
  };
  const parsed = StewardConfigSchema.safeParse(merged);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    throw new Error(`Invalid steward setting ${issue?.path.join(".")}: ${issue?.message}`);
  }
  const instructions = INSTRUCTION_FILES.map((name) => {
    const text =
      name === skillFile ? skill.slice(frontMatter?.[0].length ?? 0) : files.instructions[name];
    return text?.trim() ? `### ${name}\n${text.trim()}` : "";
  })
    .filter(Boolean)
    .join("\n\n")
    .slice(0, MAX_INSTRUCTIONS_CHARS);
  return { config: parsed.data, instructions };
}
