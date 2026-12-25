// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { assertContainedDirectory, assertContainedRegularFile } from "./fs-guard.js";

export type CIPlatform = "gitlab" | "github" | "bitbucket" | "unknown";

const ENV_SIGNALS: readonly [string, CIPlatform][] = [
  ["GITLAB_CI", "gitlab"],
  ["GITHUB_ACTIONS", "github"],
  ["BITBUCKET_BUILD_NUMBER", "bitbucket"],
  ["BITBUCKET_PIPELINE_UUID", "bitbucket"],
];

function isTruthyEnv(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== "" && normalized !== "0" && normalized !== "false";
}

function isWorkflowFilename(name: string): boolean {
  return name.endsWith(".yml") || name.endsWith(".yaml");
}

function hasContainedFile(repoRoot: string, filePath: string): boolean {
  try {
    assertContainedRegularFile(repoRoot, filePath);
    return true;
  } catch {
    return false;
  }
}

function hasGithubWorkflows(repoRoot: string): boolean {
  const ghDir = join(repoRoot, ".github", "workflows");
  let realDir: string;
  try {
    realDir = assertContainedDirectory(repoRoot, ghDir);
  } catch {
    return false;
  }
  try {
    const entries = readdirSync(realDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() || !isWorkflowFilename(entry.name)) continue;
      if (entry.isFile()) return true;
      if (entry.isSymbolicLink() && hasContainedFile(repoRoot, join(realDir, entry.name))) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

export function detectPlatform(repoRoot?: string): CIPlatform {
  if (repoRoot !== undefined) {
    const fromFiles = detectFromFiles(repoRoot);
    if (fromFiles !== "unknown") return fromFiles;
  }
  for (const [envVar, platform] of ENV_SIGNALS) {
    if (isTruthyEnv(process.env[envVar])) return platform;
  }
  return "unknown";
}

function detectFromFiles(repoRoot: string): CIPlatform {
  const hasGitlab = hasContainedFile(repoRoot, join(repoRoot, ".gitlab-ci.yml"));
  const hasBitbucket = hasContainedFile(repoRoot, join(repoRoot, "bitbucket-pipelines.yml"));
  const hasGithub = hasGithubWorkflows(repoRoot);

  const matches = [hasGitlab, hasGithub, hasBitbucket].filter(Boolean).length;
  if (matches !== 1) return "unknown";
  if (hasGitlab) return "gitlab";
  if (hasGithub) return "github";
  if (hasBitbucket) return "bitbucket";
  return "unknown";
}
