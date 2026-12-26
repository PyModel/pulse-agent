// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { redact, stripTerminalControl } from "../util.js";
import { parseGithubWorkflow } from "./ci-parser-github.js";
import { parseCIConfig } from "./ci-parser.js";
import {
  assertContainedDirectory,
  assertContainedRegularFile,
  tryReadContainedRepoFile,
} from "./fs-guard.js";
import type { CIJob } from "./models.js";

interface RepoContext {
  languages: string[];
  packageManager: string | null;
  frameworks: string[];
  ciPlatform: string | null;
  hasTestJobs: boolean;
  existingCIFile: string | null;
  entryFiles: string[];
}

const MAX_SCRIPT_PREVIEW_CHARS = 200;

const LANG_SIGNALS: readonly [string, string, string | null][] = [
  ["pyproject.toml", "python", null],
  ["setup.py", "python", "pip"],
  ["setup.cfg", "python", "pip"],
  ["requirements.txt", "python", "pip"],
  ["Pipfile", "python", "pipenv"],
  ["deno.json", "typescript", "deno"],
  ["deno.jsonc", "typescript", "deno"],
  ["package.json", "javascript", null],
  ["bun.lockb", "javascript", "bun"],
  ["bun.lock", "javascript", "bun"],
  ["pnpm-lock.yaml", "javascript", "pnpm"],
  ["yarn.lock", "javascript", "yarn"],
  ["package-lock.json", "javascript", "npm"],
  ["go.mod", "go", "go"],
  ["Cargo.toml", "rust", "cargo"],
  ["Gemfile", "ruby", "bundler"],
  ["composer.json", "php", "composer"],
];

const FRAMEWORK_SIGNALS: readonly [string, string][] = [
  ["pytest.ini", "pytest"],
  ["conftest.py", "pytest"],
  ["jest.config.js", "jest"],
  ["jest.config.ts", "jest"],
  ["vitest.config.ts", "vitest"],
  ["vitest.config.js", "vitest"],
  [".eslintrc", "eslint"],
  [".eslintrc.json", "eslint"],
  ["eslint.config.js", "eslint"],
  [".oxlintrc.json", "oxlint"],
  ["oxlint.json", "oxlint"],
  ["biome.json", "biome"],
  ["biome.jsonc", "biome"],
  [".prettierrc", "prettier"],
  ["tsconfig.json", "typescript"],
  ["deno.json", "deno"],
  ["deno.jsonc", "deno"],
  ["ruff.toml", "ruff"],
  [".ruff.toml", "ruff"],
  ["mypy.ini", "mypy"],
  [".golangci.yml", "golangci-lint"],
  [".golangci.yaml", "golangci-lint"],
  ["justfile", "just"],
  ["Justfile", "just"],
  [".justfile", "just"],
];

const CI_CONFIGS: readonly [string, string, "file" | "dir"][] = [
  [".gitlab-ci.yml", "gitlab", "file"],
  [".github/workflows", "github", "dir"],
  ["bitbucket-pipelines.yml", "bitbucket", "file"],
  [".circleci/config.yml", "circleci", "file"],
  [".travis.yml", "travis", "file"],
  ["Jenkinsfile", "jenkins", "file"],
  ["azure-pipelines.yml", "azure", "file"],
];

const ENTRY_FILE_CANDIDATES = [
  "pyproject.toml",
  "package.json",
  "deno.json",
  "deno.jsonc",
  "go.mod",
  "Cargo.toml",
  "Makefile",
  "justfile",
  "Justfile",
  ".justfile",
  "Dockerfile",
  "docker-compose.yml",
  "tsconfig.json",
  "biome.json",
  "biome.jsonc",
  ".oxlintrc.json",
  "oxlint.json",
  "ruff.toml",
  ".ruff.toml",
] as const;

const TEST_JOB_PATTERNS = new Set(["test", "lint", "check", "typecheck", "audit", "format"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isContainedFile(repoRoot: string, filePath: string): boolean {
  try {
    assertContainedRegularFile(repoRoot, filePath);
    return true;
  } catch {
    return false;
  }
}

function detectPyprojectPackageManager(repoRoot: string): string {
  if (existsSync(join(repoRoot, "uv.lock"))) return "uv";
  const text = tryReadContainedRepoFile(repoRoot, "pyproject.toml");
  if (text !== null && (text.includes("hatchling") || text.includes("[tool.hatch"))) {
    return "hatch";
  }
  return "uv";
}

function detectLanguages(repoRoot: string, ctx: RepoContext): void {
  const seenLangs = new Set<string>();

  for (const [filename, lang, pm] of LANG_SIGNALS) {
    if (!existsSync(join(repoRoot, filename))) continue;
    if (!seenLangs.has(lang)) {
      ctx.languages.push(lang);
      seenLangs.add(lang);
    }
    if (!ctx.packageManager) {
      if (filename === "pyproject.toml") {
        ctx.packageManager = detectPyprojectPackageManager(repoRoot);
      } else if (pm) {
        ctx.packageManager = pm;
      }
    }
  }
}

function detectFrameworks(repoRoot: string, ctx: RepoContext): void {
  for (const [filename, framework] of FRAMEWORK_SIGNALS) {
    if (existsSync(join(repoRoot, filename)) && !ctx.frameworks.includes(framework)) {
      ctx.frameworks.push(framework);
    }
  }

  const pyproject = join(repoRoot, "pyproject.toml");
  if (existsSync(pyproject)) {
    detectFromPyproject(repoRoot, pyproject, ctx);
  }

  const pkgJson = join(repoRoot, "package.json");
  if (existsSync(pkgJson)) {
    detectFromPackageJson(repoRoot, pkgJson, ctx);
  }
}

function resolveExistingWorkflowFile(
  repoRoot: string,
  full: string,
  relPath: string,
): { valid: boolean; file: string | null } {
  let realDir: string;
  try {
    realDir = assertContainedDirectory(repoRoot, full);
  } catch {
    return { valid: false, file: null };
  }
  try {
    const ymls = readdirSync(realDir, { withFileTypes: true })
      .filter((entry) => !entry.isDirectory() && /\.(?:ya?ml)$/.test(entry.name))
      .map((entry) => entry.name)
      .filter((name) => isContainedFile(repoRoot, join(realDir, name)))
      .sort();
    return { valid: true, file: ymls.length > 0 ? `${relPath}/${ymls[0]}` : null };
  } catch {
    return { valid: false, file: null };
  }
}

function detectCIPlatform(repoRoot: string, ctx: RepoContext): void {
  for (const [relPath, platform, kind] of CI_CONFIGS) {
    const full = join(repoRoot, relPath);
    if (!lstatSync(full, { throwIfNoEntry: false })) continue;

    if (kind === "file") {
      if (!isContainedFile(repoRoot, full)) continue;
      ctx.ciPlatform = platform;
      ctx.existingCIFile = relPath;
      return;
    }

    const wf = resolveExistingWorkflowFile(repoRoot, full, relPath);
    if (!wf.valid) continue;
    ctx.ciPlatform = platform;
    ctx.existingCIFile = wf.file;
    return;
  }
}

function collectEntryFiles(repoRoot: string, ctx: RepoContext): void {
  let entries: Set<string>;
  try {
    entries = new Set(readdirSync(repoRoot));
  } catch {
    return;
  }
  for (const name of ENTRY_FILE_CANDIDATES) {
    if (entries.has(name) && isContainedFile(repoRoot, join(repoRoot, name))) {
      ctx.entryFiles.push(name);
    }
  }
}

export function analyzeRepo(repoRoot: string): RepoContext {
  const ctx: RepoContext = {
    languages: [],
    packageManager: null,
    frameworks: [],
    ciPlatform: null,
    hasTestJobs: false,
    existingCIFile: null,
    entryFiles: [],
  };

  detectLanguages(repoRoot, ctx);
  detectFrameworks(repoRoot, ctx);
  detectCIPlatform(repoRoot, ctx);

  if (ctx.existingCIFile && ctx.ciPlatform) {
    ctx.hasTestJobs = hasTestJobs(repoRoot, ctx.ciPlatform);
  }

  collectEntryFiles(repoRoot, ctx);

  return ctx;
}

export function repoContextSummary(ctx: RepoContext): string {
  const parts: string[] = [];
  if (ctx.languages.length > 0) parts.push(`Languages: ${ctx.languages.join(", ")}`);
  if (ctx.packageManager) parts.push(`Package manager: ${ctx.packageManager}`);
  if (ctx.frameworks.length > 0) parts.push(`Frameworks/tools: ${ctx.frameworks.join(", ")}`);
  if (ctx.ciPlatform) parts.push(`CI platform: ${ctx.ciPlatform}`);
  if (ctx.existingCIFile) parts.push(`Existing CI config: ${ctx.existingCIFile}`);
  parts.push(`Has test jobs: ${ctx.hasTestJobs ? "yes" : "no"}`);
  if (ctx.entryFiles.length > 0) parts.push(`Key files: ${ctx.entryFiles.slice(0, 10).join(", ")}`);
  return parts.join("\n");
}

function detectFromPyproject(repoRoot: string, path: string, ctx: RepoContext): void {
  const text = tryReadContainedRepoFile(repoRoot, path);
  if (text === null) return;
  if (text.includes("pytest") && !ctx.frameworks.includes("pytest")) ctx.frameworks.push("pytest");
  if (text.includes("ruff") && !ctx.frameworks.includes("ruff")) ctx.frameworks.push("ruff");
  if (text.includes("mypy") && !ctx.frameworks.includes("mypy")) ctx.frameworks.push("mypy");
}

function sanitizeScriptPreview(raw: string): string {
  const cleaned = stripTerminalControl(redact(raw)).replace(/\s+/g, " ").trim();
  return cleaned.length > MAX_SCRIPT_PREVIEW_CHARS
    ? cleaned.slice(0, MAX_SCRIPT_PREVIEW_CHARS)
    : cleaned;
}

const PACKAGE_DEP_FRAMEWORKS: Record<string, string> = {
  jest: "jest",
  vitest: "vitest",
  mocha: "mocha",
  eslint: "eslint",
  oxlint: "oxlint",
  "@biomejs/biome": "biome",
  prettier: "prettier",
  typescript: "typescript",
};

function collectPackageFrameworks(parsed: Record<string, unknown>, ctx: RepoContext): void {
  const allDeps: Record<string, unknown> = {
    ...(isPlainRecord(parsed.dependencies) ? parsed.dependencies : {}),
    ...(isPlainRecord(parsed.devDependencies) ? parsed.devDependencies : {}),
  };
  for (const [dep, framework] of Object.entries(PACKAGE_DEP_FRAMEWORKS)) {
    if (Object.hasOwn(allDeps, dep) && !ctx.frameworks.includes(framework)) {
      ctx.frameworks.push(framework);
    }
  }
}

function collectPackageScripts(parsed: Record<string, unknown>, ctx: RepoContext): void {
  const scripts = isPlainRecord(parsed.scripts) ? parsed.scripts : null;
  if (!scripts) return;
  for (const key of ["test", "lint"] as const) {
    const val = scripts[key];
    if (typeof val !== "string") continue;
    const preview = sanitizeScriptPreview(val);
    if (preview) {
      ctx.entryFiles.push(`package.json scripts.${key}: ${preview}`);
    }
  }
}

function detectFromPackageJson(repoRoot: string, path: string, ctx: RepoContext): void {
  const raw = tryReadContainedRepoFile(repoRoot, path);
  if (raw === null) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (!isPlainRecord(parsed)) return;

  collectPackageFrameworks(parsed, ctx);
  collectPackageScripts(parsed, ctx);
}

function matchesTestPattern(name: string): boolean {
  const lower = name.toLowerCase();
  return [...TEST_JOB_PATTERNS].some((p) => lower.includes(p));
}

function isTestJob(job: CIJob): boolean {
  if (matchesTestPattern(job.name)) return true;
  return job.rawId !== undefined && matchesTestPattern(job.rawId);
}

function hasTestJobsGithub(repoRoot: string): boolean {
  const wfDir = join(repoRoot, ".github", "workflows");
  let realDir: string;
  try {
    realDir = assertContainedDirectory(repoRoot, wfDir);
  } catch {
    return false;
  }
  try {
    const files = readdirSync(realDir, { withFileTypes: true })
      .filter((entry) => !entry.isDirectory() && /\.(?:ya?ml)$/.test(entry.name))
      .map((entry) => entry.name)
      .sort();
    for (const file of files) {
      try {
        const jobs = parseGithubWorkflow(join(realDir, file), repoRoot);
        if (jobs.some(isTestJob)) return true;
      } catch {
        // Isolate malformed or unreadable sibling workflow files.
      }
    }
  } catch {
    return false;
  }
  return false;
}

function hasTestJobs(repoRoot: string, platform: string): boolean {
  if (platform === "github") return hasTestJobsGithub(repoRoot);
  if (platform === "gitlab" || platform === "bitbucket") {
    try {
      return parseCIConfig(repoRoot, platform).some(isTestJob);
    } catch {
      return false;
    }
  }
  return false;
}
