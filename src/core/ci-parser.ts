// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { type Dirent, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { redact } from "../util.js";
import type { CIPlatform } from "./ci-detect.js";
import { parseBitbucketPipelines } from "./ci-parser-bitbucket.js";
import { parseGithubWorkflow } from "./ci-parser-github.js";
import { parseGitlabCI } from "./ci-parser-gitlab.js";
import { CIParseError } from "./ci-parser-yaml.js";
import { assertContainedDirectory } from "./fs-guard.js";
import type { CIJob } from "./models.js";

export { CIParseError };

export interface ParseCIOptions {
  hostPlatform?: NodeJS.Platform;
}

export function parseCIConfig(
  repoRoot: string,
  platform: CIPlatform = "unknown",
  options: ParseCIOptions = {},
): CIJob[] {
  const hostPlatform = options.hostPlatform ?? process.platform;
  const jobs: CIJob[] = [];
  if (platform === "gitlab" || platform === "unknown") {
    collectGitlab(repoRoot, jobs);
  }
  if (platform === "github" || platform === "unknown") {
    collectGithub(repoRoot, jobs, hostPlatform);
  }
  if (platform === "bitbucket" || platform === "unknown") {
    collectBitbucket(repoRoot, jobs);
  }
  return disambiguateDuplicateJobs(jobs);
}

function disambiguateDuplicateJobs(jobs: CIJob[]): CIJob[] {
  const counts = new Map<string, number>();
  for (const job of jobs) {
    counts.set(job.name, (counts.get(job.name) ?? 0) + 1);
  }
  if ([...counts.values()].every((c) => c === 1)) return jobs;

  const used = new Set<string>();
  for (const job of jobs) {
    if (counts.get(job.name) === 1) used.add(job.name);
  }
  return jobs.map((job) => {
    if ((counts.get(job.name) ?? 0) <= 1) return job;
    const base = job.sourceFile ? `${job.sourceFile}:${job.name}` : job.name;
    let unique = base;
    let suffix = 2;
    while (used.has(unique)) {
      unique = `${base}-${suffix++}`;
    }
    used.add(unique);
    return { ...job, name: unique, rawId: job.rawId ?? job.name };
  });
}

function collectGitlab(repoRoot: string, jobs: CIJob[]): void {
  const glPath = join(repoRoot, ".gitlab-ci.yml");
  if (!lstatSync(glPath, { throwIfNoEntry: false })) return;
  jobs.push(...parseGitlabCI(glPath, repoRoot));
}

function collectGithub(repoRoot: string, jobs: CIJob[], hostPlatform: NodeJS.Platform): void {
  const ghDir = join(repoRoot, ".github", "workflows");
  if (!lstatSync(ghDir, { throwIfNoEntry: false })) return;

  let realGhDir: string;
  try {
    realGhDir = assertContainedDirectory(repoRoot, ghDir);
  } catch (err) {
    throw new CIParseError(`Failed to read ${ghDir}: ${redact((err as Error).message)}`);
  }

  let entries: Dirent[];
  try {
    entries = readdirSync(realGhDir, { withFileTypes: true });
  } catch (err) {
    throw new CIParseError(`Failed to read ${ghDir}: ${redact((err as Error).message)}`);
  }

  const files = entries
    .filter(
      (entry) =>
        !entry.isDirectory() && (entry.name.endsWith(".yml") || entry.name.endsWith(".yaml")),
    )
    .map((entry) => entry.name)
    .sort();

  for (const file of files) {
    jobs.push(...parseGithubWorkflow(join(realGhDir, file), repoRoot, hostPlatform));
  }
}

function collectBitbucket(repoRoot: string, jobs: CIJob[]): void {
  const bbPath = join(repoRoot, "bitbucket-pipelines.yml");
  if (!lstatSync(bbPath, { throwIfNoEntry: false })) return;
  jobs.push(...parseBitbucketPipelines(bbPath, repoRoot));
}
