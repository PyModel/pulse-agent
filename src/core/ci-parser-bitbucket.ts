// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { basename } from "node:path";
import {
  asRecord,
  completeScript,
  extractImage,
  formatCustomTagReason,
  guardedField,
  loadYamlDocument,
  normalizeScript,
} from "./ci-parser-yaml.js";
import type { CIJob } from "./models.js";

const MAX_BITBUCKET_DEPTH = 16;

const BITBUCKET_GUARDS = [
  "condition",
  "trigger",
  "deployment",
  "environment",
  "after-script",
  "services",
  "runs-on",
] as const;

interface BitbucketContext {
  defaultImage: string | null;
  filename: string;
  usedNames: Set<string>;
  result: CIJob[];
}

interface StepCounter {
  count: number;
}

function checkOidcGuard(block: Record<string, unknown> | null): string | null {
  if (!block || !Object.hasOwn(block, "oidc")) return null;
  if (block.oidc === false) return null;
  return "Unsupported Bitbucket feature: oidc";
}

function checkBitbucketBlockGuard(block: Record<string, unknown> | null): string | null {
  if (!block) return null;
  return checkOidcGuard(block) ?? guardedField(block, BITBUCKET_GUARDS);
}

function allocateUniqueName(usedNames: Set<string>, base: string): string {
  let unique = base;
  let suffix = 2;
  while (usedNames.has(unique)) {
    unique = `${base}-${suffix++}`;
  }
  usedNames.add(unique);
  return unique;
}

function pushBitbucketStep(
  ctx: BitbucketContext,
  stageLabel: string,
  step: Record<string, unknown>,
  counter: StepCounter,
  inheritedGuard: string | null,
): void {
  if (!Object.hasOwn(step, "script")) return;
  const idx = counter.count++;
  const script = normalizeScript(step.script);
  const rawName = typeof step.name === "string" ? step.name : `step-${idx}`;
  const unique = allocateUniqueName(ctx.usedNames, rawName);

  const skipReason =
    inheritedGuard ??
    checkBitbucketBlockGuard(step) ??
    (completeScript(step.script) && script.length ? null : "Unsupported Bitbucket script");

  ctx.result.push({
    name: unique,
    rawId: rawName,
    stage: stageLabel,
    script,
    image: extractImage(step.image) ?? ctx.defaultImage,
    sourceFile: ctx.filename,
    shellMode: "single-shell",
    skipReason,
  });
}

function walkSingleBitbucketEntry(
  ctx: BitbucketContext,
  stageLabel: string,
  rec: Record<string, unknown>,
  inheritedGuard: string | null,
  counter: StepCounter,
  depth: number,
): void {
  const directStep = asRecord(rec.step);
  if (directStep) {
    pushBitbucketStep(ctx, stageLabel, directStep, counter, inheritedGuard);
    return;
  }

  if (Object.hasOwn(rec, "parallel")) {
    const par = rec.parallel;
    const parObj = asRecord(par);
    const parGuard = inheritedGuard ?? checkBitbucketBlockGuard(parObj);
    const inner = Array.isArray(par) ? par : parObj?.steps;
    walkBitbucketEntries(ctx, stageLabel, inner, parGuard, counter, depth + 1);
    return;
  }

  if (Object.hasOwn(rec, "stage")) {
    const stageBlock = asRecord(rec.stage);
    if (!stageBlock) return;
    const label = typeof stageBlock.name === "string" ? stageBlock.name : "stage";
    const stageGuard = inheritedGuard ?? checkBitbucketBlockGuard(stageBlock);
    walkBitbucketEntries(
      ctx,
      `${stageLabel}:${label}`,
      stageBlock.steps,
      stageGuard,
      counter,
      depth + 1,
    );
  }
}

function walkBitbucketEntries(
  ctx: BitbucketContext,
  stageLabel: string,
  entries: unknown,
  inheritedGuard: string | null,
  counter: StepCounter,
  depth = 0,
): void {
  if (!Array.isArray(entries)) return;
  if (depth > MAX_BITBUCKET_DEPTH) {
    const rawName = `step-${counter.count++}`;
    ctx.result.push({
      name: allocateUniqueName(ctx.usedNames, rawName),
      rawId: rawName,
      stage: stageLabel,
      script: [],
      image: ctx.defaultImage,
      sourceFile: ctx.filename,
      shellMode: "single-shell",
      skipReason: "Unsupported Bitbucket nesting depth",
    });
    return;
  }

  for (const entry of entries) {
    const rec = asRecord(entry);
    if (rec) walkSingleBitbucketEntry(ctx, stageLabel, rec, inheritedGuard, counter, depth);
  }
}

export function parseBitbucketPipelines(path: string, repoRoot: string): CIJob[] {
  const loaded = loadYamlDocument(path, repoRoot);
  const doc = asRecord(loaded.data);
  if (!doc) return [];

  const pipelinesBlock = asRecord(doc.pipelines);
  if (!pipelinesBlock) return [];

  const docGuard =
    (loaded.anyCustomTag ? formatCustomTagReason(loaded.anyCustomTag) : null) ??
    checkOidcGuard(asRecord(doc.options));

  const ctx: BitbucketContext = {
    defaultImage: extractImage(doc.image),
    filename: basename(path),
    usedNames: new Set<string>(),
    result: [],
  };

  if (Object.hasOwn(pipelinesBlock, "default")) {
    walkBitbucketEntries(ctx, "default", pipelinesBlock.default, docGuard, { count: 0 });
  }

  const keyedKinds: readonly [string, string | null][] = [
    ["branches", null],
    ["pull-requests", null],
    ["tags", "Unsupported Bitbucket pipeline trigger: tags"],
    ["custom", "Unsupported Bitbucket pipeline trigger: custom"],
  ];

  for (const [kind, kindGuard] of keyedKinds) {
    const block = asRecord(pipelinesBlock[kind]);
    if (!block) continue;
    for (const [pattern, list] of Object.entries(block)) {
      walkBitbucketEntries(ctx, `${kind}:${pattern}`, list, docGuard ?? kindGuard, { count: 0 });
    }
  }

  return ctx.result;
}
