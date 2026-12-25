// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { isAbsolute } from "node:path";
import {
  type Document,
  type ParsedNode,
  isAlias,
  isMap,
  isPair,
  isScalar,
  isSeq,
  parseDocument,
} from "yaml";
import { VALID_ENV_KEY_RE, isBlockedOverrideEnvKey } from "../drivers/process.js";
import { redact } from "../util.js";
import { assertContainedRegularFile, readBoundedFile } from "./fs-guard.js";

export class CIParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CIParseError";
  }
}

const STANDARD_YAML_TAGS = new Set([
  "tag:yaml.org,2002:str",
  "tag:yaml.org,2002:int",
  "tag:yaml.org,2002:float",
  "tag:yaml.org,2002:bool",
  "tag:yaml.org,2002:null",
  "tag:yaml.org,2002:seq",
  "tag:yaml.org,2002:map",
  "tag:yaml.org,2002:merge",
]);

const MAX_AST_DEPTH = 64;

export interface LoadedYamlDocument {
  data: unknown;
  rootTag: string | null;
  topKeyTags: Map<string, string>;
  nestedKeyTags: Map<string, Map<string, string>>;
  anyCustomTag: string | null;
}

function isUnsupportedTag(tag: string | undefined): tag is string {
  return typeof tag === "string" && tag.length > 0 && !STANDARD_YAML_TAGS.has(tag);
}

export function formatCustomTagReason(tag: string): string {
  if (tag === "!reference") return "Unsupported GitLab !reference tag";
  return `Unsupported YAML tag: ${tag}`;
}

function readNodeTag(node: unknown): string | null {
  if (node && typeof node === "object" && "tag" in node) {
    const tag = (node as { tag?: string }).tag;
    if (isUnsupportedTag(tag)) return tag;
  }
  return null;
}

function extractScalarKey(node: unknown): string | null {
  if (!isScalar(node)) return null;
  const val = node.value;
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  return null;
}

function findTagInItems(
  doc: Document.Parsed<ParsedNode>,
  items: readonly unknown[],
  visited: Set<unknown>,
  depth: number,
): string | null {
  for (const item of items) {
    const found = findCustomTagInNode(doc, item, visited, depth + 1);
    if (found) return found;
  }
  return null;
}

function findCustomTagInNode(
  doc: Document.Parsed<ParsedNode>,
  node: unknown,
  visited: Set<unknown>,
  depth = 0,
): string | null {
  if (!node || typeof node !== "object" || depth > MAX_AST_DEPTH || visited.has(node)) {
    return null;
  }
  visited.add(node);

  const ownTag = readNodeTag(node);
  if (ownTag) return ownTag;

  if (isAlias(node)) {
    const target = node.resolve(doc);
    return target ? findCustomTagInNode(doc, target, visited, depth + 1) : null;
  }
  if (isPair(node)) {
    return (
      findCustomTagInNode(doc, node.key, visited, depth + 1) ??
      findCustomTagInNode(doc, node.value, visited, depth + 1)
    );
  }
  if (isSeq(node) || isMap(node)) {
    return findTagInItems(doc, node.items, visited, depth);
  }
  return null;
}

function collectNestedMapTags(
  doc: Document.Parsed<ParsedNode>,
  valueNode: unknown,
): Map<string, string> | null {
  const resolved = isAlias(valueNode) ? valueNode.resolve(doc) : valueNode;
  if (!isMap(resolved)) return null;
  const map = new Map<string, string>();
  for (const pair of resolved.items) {
    const subKey = extractScalarKey(pair.key);
    if (subKey === null) continue;
    const tag = findCustomTagInNode(doc, pair, new Set());
    if (tag && !map.has(subKey)) map.set(subKey, tag);
  }
  return map;
}

function makeTagSentinel(doc: Document.Parsed<ParsedNode>, tag: string, anchor?: string) {
  const sentinel = doc.createNode({ __pulseUnsupportedTag: tag });
  if (anchor) sentinel.anchor = anchor;
  return sentinel;
}

function replaceIfTaggedScalarOrSeq(
  doc: Document.Parsed<ParsedNode>,
  candidate: unknown,
): ReturnType<typeof makeTagSentinel> | null {
  const tag = readNodeTag(candidate);
  if (!tag || (!isSeq(candidate) && !isScalar(candidate))) return null;
  return makeTagSentinel(doc, tag, candidate.anchor);
}

function sanitizeSeqNode(
  doc: Document.Parsed<ParsedNode>,
  seq: { items: unknown[] },
  visited: Set<unknown>,
  depth: number,
): void {
  for (let i = 0; i < seq.items.length; i++) {
    const replacement = replaceIfTaggedScalarOrSeq(doc, seq.items[i]);
    if (replacement) {
      seq.items[i] = replacement;
    } else {
      sanitizeCustomTagNodes(doc, seq.items[i], visited, depth + 1);
    }
  }
}

function sanitizeMapNode(
  doc: Document.Parsed<ParsedNode>,
  map: { items: Array<{ value: unknown }> },
  visited: Set<unknown>,
  depth: number,
): void {
  for (const pair of map.items) {
    const replacement = replaceIfTaggedScalarOrSeq(doc, pair.value);
    if (replacement) {
      pair.value = replacement;
    } else {
      sanitizeCustomTagNodes(doc, pair.value, visited, depth + 1);
    }
  }
}

function sanitizeCustomTagNodes(
  doc: Document.Parsed<ParsedNode>,
  node: unknown,
  visited: Set<unknown>,
  depth = 0,
): void {
  if (!node || typeof node !== "object" || depth > MAX_AST_DEPTH || visited.has(node)) return;
  visited.add(node);

  if (isSeq(node)) {
    sanitizeSeqNode(doc, node, visited, depth);
  } else if (isMap(node)) {
    sanitizeMapNode(doc, node, visited, depth);
  }
}

function readRawYamlFile(path: string, repoRoot: string): string {
  try {
    const real = assertContainedRegularFile(repoRoot, path);
    return readBoundedFile(real);
  } catch (err) {
    throw new CIParseError(`Failed to read ${path}: ${redact((err as Error).message)}`);
  }
}

function recordMapPairTags(
  doc: Document.Parsed<ParsedNode>,
  pair: { key: unknown; value: unknown },
  topKeyTags: Map<string, string>,
  nestedKeyTags: Map<string, Map<string, string>>,
): string | null {
  const tag = findCustomTagInNode(doc, pair, new Set());
  const key = extractScalarKey(pair.key);
  if (key !== null) {
    if (tag && !topKeyTags.has(key)) topKeyTags.set(key, tag);
    const nested = collectNestedMapTags(doc, pair.value);
    if (nested && nested.size > 0) nestedKeyTags.set(key, nested);
  }
  return tag;
}

function collectDocumentTags(doc: Document.Parsed<ParsedNode>) {
  const rootNode = doc.contents;
  const rootTag = readNodeTag(rootNode);
  const topKeyTags = new Map<string, string>();
  const nestedKeyTags = new Map<string, Map<string, string>>();
  let anyCustomTag: string | null = rootTag;

  if (isMap(rootNode)) {
    for (const pair of rootNode.items) {
      const tag = recordMapPairTags(doc, pair, topKeyTags, nestedKeyTags);
      if (tag && anyCustomTag === null) anyCustomTag = tag;
    }
  } else if (rootNode) {
    anyCustomTag ??= findCustomTagInNode(doc, rootNode, new Set());
  }

  return { rootTag, topKeyTags, nestedKeyTags, anyCustomTag };
}

export function loadYamlDocument(path: string, repoRoot: string): LoadedYamlDocument {
  const text = readRawYamlFile(path, repoRoot);
  const doc = parseDocument(text, { merge: true, prettyErrors: false });
  if (doc.errors.length > 0) {
    const detail = doc.errors[0]?.message ?? "YAML syntax error";
    throw new CIParseError(`Invalid YAML in ${path}: ${redact(detail)}`);
  }

  const tags = collectDocumentTags(doc);
  sanitizeCustomTagNodes(doc, doc.contents, new Set());

  let data: unknown;
  try {
    data = doc.toJS();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new CIParseError(`Invalid YAML in ${path}: ${redact(detail)}`);
  }

  return { data, ...tags };
}

export function asRecord(val: unknown): Record<string, unknown> | null {
  if (typeof val === "object" && val !== null && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return null;
}

export function normalizeScript(raw: unknown): string[] {
  if (raw === null || raw === undefined) return [];
  if (typeof raw === "string") return [raw];
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    if (typeof item === "string") return item;
    if (Array.isArray(item)) return item.filter((x): x is string => typeof x === "string");
    return [];
  });
}

export function completeScript(raw: unknown): boolean {
  const command = (v: unknown) => typeof v === "string" && v.trim().length > 0;
  if (!Array.isArray(raw)) return command(raw);
  return raw.every((v) => (Array.isArray(v) ? v.every(command) : command(v)));
}

export function guardedField(
  block: Record<string, unknown>,
  fields: readonly string[],
): string | null {
  const key = fields.find((field) => Object.hasOwn(block, field));
  return key ? `Unsupported CI field: ${key}` : null;
}

export function extractImage(raw: unknown): string | null {
  if (typeof raw === "string") return raw;
  const rec = asRecord(raw);
  if (rec && typeof rec.name === "string") return rec.name;
  return null;
}

export function validateSafeWorkingDir(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("${{")) return null;
  if (isAbsolute(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\")) return null;
  if (/^[A-Za-z]:/.test(trimmed)) return null;
  if (trimmed.split(/[\\/]/).some((part) => part === "..")) return null;
  return trimmed;
}

const GITLAB_DYNAMIC_VAR_RE = /\$[A-Za-z_{$]|\$\{\{/;

export function extractStaticEnvMap(
  raw: unknown,
  rejectDollarExpansion: boolean,
): { ok: true; env: Record<string, string> } | { ok: false } {
  if (raw === undefined) return { ok: true, env: {} };
  const rec = asRecord(raw);
  if (!rec) return { ok: false };
  const env: Record<string, string> = {};
  for (const [key, val] of Object.entries(rec)) {
    if (!VALID_ENV_KEY_RE.test(key) || isBlockedOverrideEnvKey(key)) return { ok: false };
    if (typeof val !== "string" && typeof val !== "number" && typeof val !== "boolean") {
      return { ok: false };
    }
    const str = String(val);
    if (str.includes("\0") || str.includes("${{")) return { ok: false };
    if (rejectDollarExpansion && GITLAB_DYNAMIC_VAR_RE.test(str)) return { ok: false };
    env[key] = str;
  }
  return { ok: true, env };
}
