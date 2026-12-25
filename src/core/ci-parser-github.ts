// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { basename } from "node:path";
import {
  type LoadedYamlDocument,
  asRecord,
  extractStaticEnvMap,
  formatCustomTagReason,
  loadYamlDocument,
  validateSafeWorkingDir,
} from "./ci-parser-yaml.js";
import type { CIJob } from "./models.js";

const LOCAL_GITHUB_TRIGGERS = new Set(["push", "pull_request", "merge_group"]);

const GITHUB_BLOCKED_KEYS = [
  "if",
  "environment",
  "strategy",
  "services",
  "container",
  "needs",
  "continue-on-error",
  "timeout-minutes",
] as const;

const unsupported = (field: string) => `Unsupported GitHub Actions field: ${field}`;

function extractGithubSteps(steps: unknown): string[] {
  if (!Array.isArray(steps)) return [];
  const script: string[] = [];
  for (const step of steps) {
    const rec = asRecord(step);
    if (!rec) continue;
    const run = rec.run;
    if (typeof run === "string") {
      script.push(run);
    } else if (Array.isArray(run)) {
      script.push(...run.filter((x): x is string => typeof x === "string"));
    }
  }
  return script;
}

function extractGithubImage(def: Record<string, unknown>): string | null {
  const container = def.container;
  if (typeof container === "string") return container;
  const rec = asRecord(container);
  if (rec && typeof rec.image === "string") return rec.image;
  return null;
}

function checkWorkflowTriggers(doc: Record<string, unknown>): string | null {
  if (!Object.hasOwn(doc, "on")) return null;
  const rawOn = doc.on;
  let triggers: string[];
  if (typeof rawOn === "string") {
    triggers = rawOn.trim() ? [rawOn.trim()] : [];
  } else if (Array.isArray(rawOn)) {
    if (!rawOn.every((item) => typeof item === "string" && item.trim().length > 0)) {
      return "Unsupported CI trigger: invalid";
    }
    triggers = rawOn.map((item) => item.trim());
  } else {
    const rec = asRecord(rawOn);
    if (!rec) return "Unsupported CI trigger: invalid";
    triggers = Object.keys(rec);
  }

  if (triggers.includes("release")) return "Unsupported CI trigger: release";
  if (triggers.length === 0) return "Unsupported CI trigger: empty";
  if (!triggers.some((t) => LOCAL_GITHUB_TRIGGERS.has(t))) {
    return `Unsupported CI trigger: ${triggers[0]}`;
  }
  return null;
}

function extractRunnerLabels(rawRunsOn: unknown): string[] | null {
  if (typeof rawRunsOn === "string") return [rawRunsOn];
  if (Array.isArray(rawRunsOn)) {
    return rawRunsOn.every((v) => typeof v === "string") ? rawRunsOn : null;
  }
  const obj = asRecord(rawRunsOn);
  if (!obj) return null;
  const labels: string[] = [];
  if (typeof obj.group === "string") labels.push(obj.group);
  if (typeof obj.labels === "string") {
    labels.push(obj.labels);
  } else if (Array.isArray(obj.labels)) {
    if (!obj.labels.every((v) => typeof v === "string")) return null;
    labels.push(...obj.labels);
  } else if (obj.labels !== undefined) {
    return null;
  }
  return labels.length > 0 ? labels : null;
}

function checkRunnerOs(job: Record<string, unknown>, hostPlatform: NodeJS.Platform): string | null {
  if (!Object.hasOwn(job, "runs-on")) return null;
  const labels = extractRunnerLabels(job["runs-on"]);
  if (!labels) return unsupported("runs-on");
  for (const label of labels) {
    if (label.includes("${{")) return unsupported("runs-on");
    const lower = label.trim().toLowerCase();
    if (lower.startsWith("windows") || lower === "win32" || lower.includes("windows-")) {
      return "Unsupported runner OS: windows";
    }
    if (
      hostPlatform !== "darwin" &&
      (lower.startsWith("macos") || lower.startsWith("osx") || lower === "darwin")
    ) {
      return "Unsupported runner OS: macos";
    }
  }
  return null;
}

function checkPermissionsValue(raw: unknown): string | null {
  if (raw === undefined) return null;
  if (raw === "read-all") return null;
  if (raw === "write-all") return "Unsupported CI permissions: write-all";
  const rec = asRecord(raw);
  if (!rec) return "Unsupported CI permissions";
  for (const [scope, level] of Object.entries(rec)) {
    if (level === "write") return `Unsupported CI permissions: ${scope}: write`;
    if (level !== "read" && level !== "none") return `Unsupported CI permissions: ${scope}`;
  }
  return null;
}

interface ParsedDefaults {
  workingDir?: string;
  shell?: string;
  error: string | null;
}

function parseDefaultsRunBlock(run: Record<string, unknown>): ParsedDefaults {
  if (Object.keys(run).some((key) => key !== "working-directory" && key !== "shell")) {
    return { error: unsupported("defaults") };
  }
  let workingDir: string | undefined;
  if (Object.hasOwn(run, "working-directory")) {
    const safeDir = validateSafeWorkingDir(run["working-directory"]);
    if (!safeDir) return { error: unsupported("working-directory") };
    workingDir = safeDir;
  }
  if (Object.hasOwn(run, "shell") && run.shell !== "bash") {
    return { error: unsupported("shell") };
  }
  return {
    workingDir,
    shell: Object.hasOwn(run, "shell") ? "bash" : undefined,
    error: null,
  };
}

function parseDefaultsBlock(raw: unknown): ParsedDefaults {
  if (raw === undefined) return { error: null };
  const defaults = asRecord(raw);
  if (!defaults || Object.keys(defaults).some((key) => key !== "run")) {
    return { error: unsupported("defaults") };
  }
  if (!Object.hasOwn(defaults, "run")) return { error: null };
  const run = asRecord(defaults.run);
  return run ? parseDefaultsRunBlock(run) : { error: unsupported("defaults") };
}

function inspectStep(
  step: unknown,
  defaultWorkingDir: string | undefined,
): { error: string | null; isRun: boolean; workingDir: string | undefined } {
  const fields = asRecord(step);
  if (!fields) return { error: unsupported("step"), isRun: false, workingDir: undefined };
  for (const key of ["if", "env", "continue-on-error", "timeout-minutes"]) {
    if (Object.hasOwn(fields, key)) {
      return { error: unsupported(key), isRun: false, workingDir: undefined };
    }
  }
  if (Object.hasOwn(fields, "shell") && fields.shell !== "bash") {
    return { error: unsupported("shell"), isRun: false, workingDir: undefined };
  }
  if (Object.hasOwn(fields, "uses")) {
    if (
      Object.hasOwn(fields, "working-directory") ||
      typeof fields.uses !== "string" ||
      !/^actions\/checkout@/.test(fields.uses) ||
      Object.hasOwn(fields, "with") ||
      Object.hasOwn(fields, "run")
    ) {
      return { error: unsupported("uses"), isRun: false, workingDir: undefined };
    }
    return { error: null, isRun: false, workingDir: undefined };
  }
  if (typeof fields.run !== "string" || !fields.run.trim() || fields.run.includes("${{")) {
    return { error: unsupported("run"), isRun: true, workingDir: undefined };
  }
  let stepDir = defaultWorkingDir;
  if (Object.hasOwn(fields, "working-directory")) {
    const safeDir = validateSafeWorkingDir(fields["working-directory"]);
    if (!safeDir) {
      return { error: unsupported("working-directory"), isRun: true, workingDir: undefined };
    }
    stepDir = safeDir;
  }
  return { error: null, isRun: true, workingDir: stepDir };
}

function inspectStepsAndWorkingDir(
  steps: unknown,
  defaultWorkingDir: string | undefined,
): { error: string | null; workingDir: string | undefined } {
  if (!Array.isArray(steps)) return { error: unsupported("steps"), workingDir: undefined };
  let resolvedDir: string | undefined;
  let seenRunStep = false;
  for (const step of steps) {
    const check = inspectStep(step, defaultWorkingDir);
    if (check.error) return { error: check.error, workingDir: undefined };
    if (!check.isRun) continue;
    if (!seenRunStep) {
      resolvedDir = check.workingDir;
      seenRunStep = true;
    } else if (check.workingDir !== resolvedDir) {
      return { error: unsupported("working-directory"), workingDir: undefined };
    }
  }
  return { error: null, workingDir: resolvedDir };
}

function findWorkflowCustomTag(loaded: LoadedYamlDocument): string | null {
  if (loaded.rootTag) return loaded.rootTag;
  for (const [key, tag] of loaded.topKeyTags) {
    if (key !== "jobs") return tag;
  }
  return null;
}

function checkBlockedKeys(
  doc: Record<string, unknown>,
  job: Record<string, unknown>,
): string | null {
  for (const block of [doc, job]) {
    for (const key of GITHUB_BLOCKED_KEYS) {
      if (Object.hasOwn(block, key)) return unsupported(key);
    }
  }
  return null;
}

function analyzeGithubJob(
  jobName: string,
  doc: Record<string, unknown>,
  def: Record<string, unknown>,
  loaded: LoadedYamlDocument,
  workflowTag: string | null,
  hostPlatform: NodeJS.Platform,
): {
  skipReason: string | null;
  workingDir?: string;
  env?: Record<string, string>;
} {
  const jobTag = workflowTag ?? loaded.nestedKeyTags.get("jobs")?.get(jobName) ?? null;
  if (jobTag) return { skipReason: formatCustomTagReason(jobTag) };

  const triggerErr = checkWorkflowTriggers(doc);
  if (triggerErr) return { skipReason: triggerErr };

  const permErr = checkPermissionsValue(doc.permissions) ?? checkPermissionsValue(def.permissions);
  if (permErr) return { skipReason: permErr };

  const runnerErr = checkRunnerOs(def, hostPlatform);
  if (runnerErr) return { skipReason: runnerErr };

  const blockedErr = checkBlockedKeys(doc, def);
  if (blockedErr) return { skipReason: blockedErr };

  const docDefaults = parseDefaultsBlock(doc.defaults);
  if (docDefaults.error) return { skipReason: docDefaults.error };
  const jobDefaults = parseDefaultsBlock(def.defaults);
  if (jobDefaults.error) return { skipReason: jobDefaults.error };

  const docEnv = extractStaticEnvMap(doc.env, false);
  if (!docEnv.ok) return { skipReason: unsupported("env") };
  const jobEnv = extractStaticEnvMap(def.env, false);
  if (!jobEnv.ok) return { skipReason: unsupported("env") };
  const mergedEnv = { ...docEnv.env, ...jobEnv.env };

  const defaultWorkingDir = jobDefaults.workingDir ?? docDefaults.workingDir;
  const stepCheck = inspectStepsAndWorkingDir(def.steps, defaultWorkingDir);
  if (stepCheck.error) return { skipReason: stepCheck.error };

  return {
    skipReason: null,
    workingDir: stepCheck.workingDir,
    env: Object.keys(mergedEnv).length > 0 ? mergedEnv : undefined,
  };
}

export function parseGithubWorkflow(
  path: string,
  repoRoot: string,
  hostPlatform: NodeJS.Platform = process.platform,
): CIJob[] {
  const loaded = loadYamlDocument(path, repoRoot);
  const doc = asRecord(loaded.data);
  if (!doc) return [];

  const jobsBlock = asRecord(doc.jobs);
  if (!jobsBlock) return [];

  const filename = basename(path);
  const stage = `workflow:${filename}`;
  const workflowTag = findWorkflowCustomTag(loaded);
  const result: CIJob[] = [];

  for (const [jobName, jobDef] of Object.entries(jobsBlock)) {
    const def = asRecord(jobDef);
    if (!def) continue;
    const script = extractGithubSteps(def.steps);
    const hasCustomTag =
      workflowTag !== null || loaded.nestedKeyTags.get("jobs")?.has(jobName) === true;
    if (script.length === 0 && !hasCustomTag) continue;

    const analysis = analyzeGithubJob(jobName, doc, def, loaded, workflowTag, hostPlatform);
    const job: CIJob = {
      name: jobName,
      rawId: jobName,
      stage,
      script,
      image: extractGithubImage(def),
      sourceFile: filename,
      shellMode: "per-step",
      skipReason: analysis.skipReason,
    };
    if (analysis.workingDir) job.workingDir = analysis.workingDir;
    if (analysis.env) job.env = analysis.env;
    result.push(job);
  }

  return result;
}
