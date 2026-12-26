// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { basename } from "node:path";
import {
  type LoadedYamlDocument,
  asRecord,
  completeScript,
  extractImage,
  extractStaticEnvMap,
  formatCustomTagReason,
  guardedField,
  loadYamlDocument,
  normalizeScript,
} from "./ci-parser-yaml.js";
import type { CIJob } from "./models.js";

const MAX_EXTENDS_DEPTH = 16;

const GITLAB_RESERVED_KEYS = new Set([
  "default",
  "image",
  "include",
  "services",
  "stages",
  "variables",
  "workflow",
  "cache",
  "before_script",
  "after_script",
  "spec",
]);

const DEFAULT_GITLAB_STAGES = [".pre", "build", "test", "deploy", ".post"];

const GITLAB_DOC_GUARDS = ["workflow", "include", "after_script", "services", "spec"] as const;
const GITLAB_DEFAULT_GUARDS = ["after_script", "services", "hooks"] as const;
const GITLAB_JOB_GUARDS = [
  "run",
  "release",
  "secrets",
  "id_tokens",
  "spec",
  "rules",
  "only",
  "except",
  "when",
  "environment",
  "trigger",
  "after_script",
  "services",
  "hooks",
  "needs",
  "parallel",
] as const;

interface ExtendsResolution {
  block: Record<string, unknown>;
  error: string | null;
  ancestorTag: string | null;
}

function mergeVariables(parentVal: unknown, childVal: unknown): unknown {
  const parentRec = asRecord(parentVal);
  const childRec = asRecord(childVal);
  if (!parentRec) return parentVal;
  if (!childRec) return childVal;
  return { ...parentRec, ...childRec };
}

function mergeJobBlocks(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (key === "extends") continue;
    if (key === "variables" && Object.hasOwn(merged, "variables")) {
      merged.variables = mergeVariables(merged.variables, value);
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

function parseExtendsList(raw: unknown): string[] | null {
  if (typeof raw === "string" && raw.trim().length > 0) return [raw];
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const list: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.trim().length === 0) return null;
    list.push(item);
  }
  return list;
}

function resolveGitlabExtends(
  jobName: string,
  block: Record<string, unknown>,
  doc: Record<string, unknown>,
  loaded: LoadedYamlDocument,
  visiting = new Set<string>(),
  depth = 0,
): ExtendsResolution {
  if (!Object.hasOwn(block, "extends")) {
    return { block, error: null, ancestorTag: null };
  }
  if (depth >= MAX_EXTENDS_DEPTH) {
    return {
      block,
      error: "Unsupported GitLab extends: maximum nesting depth exceeded",
      ancestorTag: null,
    };
  }
  const parents = parseExtendsList(block.extends);
  if (!parents) {
    return { block, error: "Unsupported CI field: extends", ancestorTag: null };
  }

  visiting.add(jobName);
  let merged: Record<string, unknown> = {};
  let ancestorTag: string | null = null;
  let error: string | null = null;

  for (const parentName of parents) {
    if (visiting.has(parentName)) {
      error ??= "Unsupported GitLab extends: circular inheritance";
      continue;
    }
    if (GITLAB_RESERVED_KEYS.has(parentName)) {
      error ??= `Unsupported GitLab extends: invalid template ${parentName}`;
      continue;
    }
    const parentRaw = asRecord(doc[parentName]);
    if (!parentRaw) {
      error ??= `Unsupported GitLab extends: missing template ${parentName}`;
      continue;
    }
    ancestorTag ??= loaded.topKeyTags.get(parentName) ?? null;
    const resolvedParent = resolveGitlabExtends(
      parentName,
      parentRaw,
      doc,
      loaded,
      visiting,
      depth + 1,
    );
    ancestorTag ??= resolvedParent.ancestorTag;
    error ??= resolvedParent.error;
    merged = mergeJobBlocks(merged, resolvedParent.block);
  }

  visiting.delete(jobName);
  return { block: mergeJobBlocks(merged, block), error, ancestorTag };
}

function resolveGitlabStages(doc: Record<string, unknown>): string[] {
  const raw = doc.stages;
  if (Array.isArray(raw) && raw.length > 0) {
    return raw.filter((s): s is string => typeof s === "string");
  }
  return [...DEFAULT_GITLAB_STAGES];
}

function resolveGitlabDefaultImage(doc: Record<string, unknown>): string | null {
  const defaultBlock = asRecord(doc.default);
  if (defaultBlock) {
    const img = extractImage(defaultBlock.image);
    if (img !== null) return img;
  }
  return extractImage(doc.image);
}

function resolveBeforeScriptSource(
  doc: Record<string, unknown>,
  defaults: Record<string, unknown>,
  block: Record<string, unknown>,
): { value: unknown; source: "job" | "default" | "top" | "none" } {
  if (Object.hasOwn(block, "before_script")) {
    return { value: block.before_script, source: "job" };
  }
  if (Object.hasOwn(defaults, "before_script")) {
    return { value: defaults.before_script, source: "default" };
  }
  if (Object.hasOwn(doc, "before_script")) {
    return { value: doc.before_script, source: "top" };
  }
  return { value: undefined, source: "none" };
}

function findDefaultBlockTag(
  beforeSource: "job" | "default" | "top" | "none",
  loaded: LoadedYamlDocument,
): string | null {
  const defaultFieldTags = loaded.nestedKeyTags.get("default");
  if (!defaultFieldTags) {
    return loaded.topKeyTags.get("default") ?? null;
  }
  for (const [key, tag] of defaultFieldTags) {
    if (key !== "before_script") return tag;
  }
  return beforeSource === "default" ? (defaultFieldTags.get("before_script") ?? null) : null;
}

function findGitlabCustomTag(
  name: string,
  beforeSource: "job" | "default" | "top" | "none",
  ancestorTag: string | null,
  loaded: LoadedYamlDocument,
): string | null {
  const direct = loaded.rootTag ?? loaded.topKeyTags.get(name) ?? ancestorTag;
  if (direct) return direct;

  const defaultTag = findDefaultBlockTag(beforeSource, loaded);
  if (defaultTag) return defaultTag;

  if (beforeSource === "top") {
    const topBefore = loaded.topKeyTags.get("before_script");
    if (topBefore) return topBefore;
  }
  return loaded.topKeyTags.get("variables") ?? null;
}

function resolveGitlabVariables(
  doc: Record<string, unknown>,
  block: Record<string, unknown>,
): { ok: true; env: Record<string, string> | undefined } | { ok: false } {
  const globalVars = extractStaticEnvMap(doc.variables, true);
  if (!globalVars.ok) return { ok: false };
  const jobVars = extractStaticEnvMap(block.variables, true);
  if (!jobVars.ok) return { ok: false };
  const merged = { ...globalVars.env, ...jobVars.env };
  return { ok: true, env: Object.keys(merged).length > 0 ? merged : undefined };
}

function gitlabLimitation(
  name: string,
  doc: Record<string, unknown>,
  defaults: Record<string, unknown>,
  block: Record<string, unknown>,
  before: { value: unknown; source: "job" | "default" | "top" | "none" },
  extendsError: string | null,
  ancestorTag: string | null,
  varsValid: boolean,
  loaded: LoadedYamlDocument,
): string | null {
  const customTag = findGitlabCustomTag(name, before.source, ancestorTag, loaded);
  if (customTag) return formatCustomTagReason(customTag);

  const global =
    guardedField(doc, GITLAB_DOC_GUARDS) ?? guardedField(defaults, GITLAB_DEFAULT_GUARDS);
  if (global) return global;

  if (extendsError) return extendsError;

  // R22: Check guarded job fields (including `run`, `release`, `secrets`, `id_tokens`) BEFORE script completeness.
  const jobGuard = guardedField(block, GITLAB_JOB_GUARDS);
  if (jobGuard) return jobGuard;

  if (!varsValid) return "Unsupported CI field: variables";
  if (before.value !== undefined && !completeScript(before.value)) {
    return "Unsupported GitLab before_script";
  }
  if (!completeScript(block.script) || !normalizeScript(block.script).length) {
    return "Unsupported GitLab script";
  }
  return null;
}

function buildGitlabJob(
  name: string,
  rawBlock: Record<string, unknown>,
  path: string,
  defaultImage: string | null,
  doc: Record<string, unknown>,
  loaded: LoadedYamlDocument,
): CIJob | null {
  const resolved = resolveGitlabExtends(name, rawBlock, doc, loaded);
  const block = resolved.block;
  const hasRunnableField =
    Object.hasOwn(block, "script") ||
    Object.hasOwn(block, "run") ||
    Object.hasOwn(block, "release") ||
    resolved.error !== null;
  if (!hasRunnableField) return null;

  const defaults = asRecord(doc.default) ?? {};
  const jobImage = extractImage(block.image) ?? defaultImage;
  const before = resolveBeforeScriptSource(doc, defaults, block);
  const beforeScript = normalizeScript(before.value);
  let script = normalizeScript(block.script);
  if (script.length === 0) script = normalizeScript(block.run);
  const stage = typeof block.stage === "string" ? block.stage : "test";
  const vars = resolveGitlabVariables(doc, block);

  const skipReason = gitlabLimitation(
    name,
    doc,
    defaults,
    block,
    before,
    resolved.error,
    resolved.ancestorTag,
    vars.ok,
    loaded,
  );

  const job: CIJob = {
    name,
    rawId: name,
    stage,
    script: [...beforeScript, ...script],
    image: jobImage,
    sourceFile: basename(path),
    shellMode: "single-shell",
    skipReason,
  };
  if (vars.ok && vars.env) {
    job.env = vars.env;
  }
  return job;
}

function orderByStage(byStage: Map<string, CIJob[]>, stagesOrder: string[]): CIJob[] {
  const ordered: CIJob[] = [];
  for (const stage of stagesOrder) {
    const jobs = byStage.get(stage);
    if (jobs) ordered.push(...jobs);
  }
  for (const [stage, jobs] of byStage) {
    if (!stagesOrder.includes(stage)) ordered.push(...jobs);
  }
  return ordered;
}

function isGitlabJobCandidate(key: string, value: unknown): Record<string, unknown> | null {
  if (key.startsWith(".") || GITLAB_RESERVED_KEYS.has(key)) return null;
  const block = asRecord(value);
  if (!block) return null;
  const hasKey =
    Object.hasOwn(block, "script") ||
    Object.hasOwn(block, "run") ||
    Object.hasOwn(block, "extends") ||
    Object.hasOwn(block, "release");
  return hasKey ? block : null;
}

export function parseGitlabCI(path: string, repoRoot: string): CIJob[] {
  const loaded = loadYamlDocument(path, repoRoot);
  const doc = asRecord(loaded.data);
  if (!doc) return [];

  const stagesOrder = resolveGitlabStages(doc);
  const defaultImage = resolveGitlabDefaultImage(doc);
  const byStage = new Map<string, CIJob[]>();

  for (const [key, value] of Object.entries(doc)) {
    const block = isGitlabJobCandidate(key, value);
    if (!block) continue;

    const job = buildGitlabJob(key, block, path, defaultImage, doc, loaded);
    if (!job) continue;
    if (!stagesOrder.includes(job.stage)) stagesOrder.push(job.stage);
    const list = byStage.get(job.stage) ?? [];
    list.push(job);
    byStage.set(job.stage, list);
  }

  return orderByStage(byStage, stagesOrder);
}
