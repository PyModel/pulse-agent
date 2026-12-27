// SPDX-License-Identifier: MIT
import { hasShellCommand } from "../util.js";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { isPathInsideRoot, readBoundedFile } from "../core/fs-guard.js";
import { checkName, oid } from "../pr/evidence.js";
import { isValidGitHubRepo } from "../pr/types.js";

const branch = z
  .string()
  .max(255)
  .regex(/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/)
  .refine(
    (s) =>
      !s.includes("..") &&
      !s.endsWith(".") &&
      s.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock")),
  );
const text = z
  .string()
  .min(1)
  .max(4096)
  .refine((s) => s.trim() === s && !s.includes("\0"));
const unique = (names: string[]) => names.length === new Set(names).size;
const mapping = z
  .object({
    name: checkName,
    appId: z.number().int().positive().safe(),
    repair: z
      .object({
        job: z.string().regex(/^[\w.-]+\.ya?ml:[\w-]+$/),
        files: z.array(text).min(1).max(100).refine(unique),
      })
      .strict()
      .optional(),
  })
  .strict();

export const planSchema = z
  .object({
    version: z.literal(1),
    repo: z.string().refine(isValidGitHubRepo),
    repositoryId: z.number().int().positive().safe(),
    pr: z.number().int().positive().safe(),
    head: oid,
    branch,
    base: branch,
    actor: z.string().regex(/^[A-Za-z0-9-]+(?:\[bot\])?$/),
    checks: z
      .array(mapping)
      .min(1)
      .max(100)
      .refine((rows) => unique(rows.map((r) => r.name))),
    verify: z.array(text.refine(hasShellCommand)).max(32).default([]),
    collector: z.union([text.refine(isAbsolute), z.object({ check: checkName }).strict()]),
    maxRounds: z.number().int().min(1).max(10).default(3),
    postMergeChecks: z.array(checkName).max(100).refine(unique).default([]),
  })
  .strict()
  .refine(
    (p) =>
      p.branch !== p.base &&
      !p.branch.startsWith("release-please--") &&
      (!p.checks.some((c) => c.repair) || p.verify.length > 0),
    "Distinct branches and verification commands for repairs are required",
  )
  .refine(
    ({ checks, collector }) =>
      typeof collector === "string" ||
      (checks.length > 1 && checks.some((c) => c.name === collector.check && !c.repair)),
    { path: ["collector"], message: "A policy App must be a separate, pinned check" },
  )
  .refine((p) => p.postMergeChecks.every((name) => p.checks.some((c) => c.name === name)), {
    path: ["postMergeChecks"],
    message: "Post-merge checks must have a trusted check mapping",
  });
export type FollowPlan = z.infer<typeof planSchema>;
export const digest = (data: string) => createHash("sha256").update(data).digest("hex");

export function stopsFollow(labels: readonly { name: string }[]) {
  return labels.some(({ name }) =>
    ["pulse-steward-watching", "pulse-steward-working", "pulse-follow-stop"].includes(
      name.toLowerCase(),
    ),
  );
}

// Authority is local. A candidate may never supply its own plan or evidence executable.
function trustedFile(path: string, max: number, executable = false) {
  if (!isAbsolute(path) || isPathInsideRoot(realpathSync("."), realpathSync(path)))
    throw new Error("Use an absolute trusted file outside the working directory");
  for (let dir = dirname(realpathSync(path)); dir !== dirname(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, ".git")))
      throw new Error("Trusted files must be outside Git checkouts");
  }
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    (executable && (stat.mode & 0o111) === 0) ||
    stat.nlink !== 1 ||
    (stat.mode & 0o022) !== 0 ||
    (process.getuid && stat.uid !== process.getuid() && stat.uid !== 0)
  )
    throw new Error("Unsafe owner, type or permissions on trusted file");
  return readBoundedFile(path, max);
}

export function loadPlan(path: string) {
  const raw = trustedFile(path, 128 * 1024);
  const parsed = planSchema.safeParse(JSON.parse(raw));
  if (!parsed.success)
    throw new Error("Invalid follow plan at " + (parsed.error.issues[0]?.path.join(".") || "root"));
  const plan = parsed.data;
  const fingerprint = () =>
    typeof plan.collector === "string"
      ? digest(trustedFile(plan.collector, 8 * 1024 * 1024, true))
      : null;
  const collector = fingerprint();
  const identity = digest(JSON.stringify([plan, collector]));
  return {
    plan,
    identity,
    assertCurrent() {
      if (trustedFile(path, 128 * 1024) !== raw || fingerprint() !== collector)
        throw new Error("Follow plan or trusted collector changed");
    },
  };
}
