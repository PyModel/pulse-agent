// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { runProcess } from "../core/executor.js";
import { isPathInsideRoot, readBoundedFile, resolveRealPathLexical } from "../core/fs-guard.js";
import type { FixContext } from "../core/models.js";
import { redact, which } from "../util.js";
import type { DriverFailureCode, DriverResult } from "./types.js";

export interface DriverInvocation {
  binary: string;
  timeoutSeconds: number;
  args: string[];
  stdin?: string;
  extraEnv?: Record<string, string>;
  allowEnv?: readonly string[];
  allowedPaths?: readonly string[];
  model?: string;
  retryDiff?: string;
  signal?: AbortSignal;
  onStdout?: (chunk: string) => void;
  finish?: () => string;
  onFlush?: () => void;
  getStreamError?: () => string | null;
  getCostUsd?: () => number | undefined;
}

export const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const SENSITIVE_ENV_PREFIX =
  /^(?:GH_|GITHUB_|GIT_|GITLAB_|GL_|BITBUCKET_|SSH_|AWS_|GOOGLE_|AZURE_|NPM_TOKEN|NPM_CONFIG_|NODE_AUTH_TOKEN|PYPI_|CARGO_REGISTRY_|CLOUDFLARE_|RAILWAY_|DOCKER_|STRIPE_|TWILIO_|SENDGRID_|DATABASE_URL|POSTGRES_URL|POSTGRES_PASSWORD|PGPASSWORD|MYSQL_PWD|REDIS_URL|REDIS_PASSWORD|KUBECONFIG|ANTHROPIC_AUTH_TOKEN|BASH_FUNC_)/i;
const SENSITIVE_ENV_SUFFIX = /(?:_PASSWORD|_PRIVATE_KEY|_SECRET(?:_KEY)?|_AUTH_TOKEN)$/i;
const DANGEROUS_OVERRIDE_ENV =
  /^(?:PATH|HOME|XDG_CONFIG_HOME|LD_.*|DYLD_.*|NODE_OPTIONS|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|SSL_CERT_FILE|SSL_CERT_DIR|CURL_CA_BUNDLE|REQUESTS_CA_BUNDLE|BASH_FUNC_.*|ZDOTDIR|BASH_ENV|ENV|PROMPT_COMMAND|SHELLOPTS|PS4|IFS|PYTHON.*|PERL5.*|RUBYOPT|.*_PROXY|.*_BASE_URL|OPENAI_API_BASE|OPENAI_BASE_URL|ANTHROPIC_BASE_URL|CLAUDE_CONFIG_DIR|CODEX_HOME|OPENCODE_CONFIG|OPENCODE_CONFIG_DIR|OPENCODE_CONFIG_CONTENT|PI_CODING_AGENT_DIR|GH_TOKEN|GITHUB_TOKEN)$/i;

const TOP_PROTECTED_PATHS = [
  ".github/workflows",
  ".github/actions",
  ".gitlab-ci.yml",
  "bitbucket-pipelines.yml",
  ".pulse.yml",
  ".pulse.yaml",
  ".gitmodules",
  ".gitignore",
  ".gitattributes",
  ".githooks",
  ".husky",
  "POLICY.md",
];
const NESTED_PROTECTED_GLOBS = ["**/.gitignore", "**/.gitattributes", "**/POLICY.md"];
const TOP_PROTECTED_PATHSPECS = TOP_PROTECTED_PATHS.map((p) => `:(top,icase,literal)${p}`);
const ALL_PROTECTED_PATHSPECS = [
  ...TOP_PROTECTED_PATHSPECS,
  ...NESTED_PROTECTED_GLOBS.map((p) => `:(top,icase,glob)${p}`),
];
const TOP_LEVEL_PROTECTED_NAMES = new Set(
  TOP_PROTECTED_PATHS.filter((p) => !p.includes("/")).map((p) => p.toLowerCase()),
);
const GITHUB_PROTECTED_CHILDREN = new Set(["workflows", "actions"]);
const RAW_DIFF_FLAGS = ["--raw", "-z", "--no-renames", "--no-ext-diff", "--no-textconv"] as const;
const BASE_GIT_FLAGS = [
  "--no-replace-objects",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.attributesfile=/dev/null",
  "-c",
  "diff.external=",
] as const;

const HASH_CHUNK_BYTES = 64 * 1024;
const MAX_CONTROL_FILE_BYTES = 4 * 1024 * 1024;
const MAX_INDEX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_CONFIG_PARSE_BYTES = 1024 * 1024;
const MAX_WORKTREE_HASH_BYTES = 64 * 1024 * 1024;
const POST_FIX_VERIFY_GRACE_MS = 15_000;
const SHA_RE = /^[0-9a-f]{40,64}$/i;

type Hash = ReturnType<typeof createHash>;
type LStat = ReturnType<typeof fs.lstatSync>;
type GitRunner = (args: string[], dl?: number, allowExitOne?: boolean) => Promise<string>;
type HashState = { symlinkViolation: boolean };
type WalkCtx = { h: Hash; cwd: string; state: HashState; visited: Set<string> };
type Refusal = { reason: string; failureCode: DriverFailureCode };
type RawDiffEntry = { newMode: string; newSha: string; status: string };

/**
 * Internal registry allowing built-in presets (e.g. opencode read-only config) to supply
 * locked-down env overrides without opening `DANGEROUS_OVERRIDE_ENV` to untrusted configs.
 */
const TRUSTED_ENV_KEYS = new WeakMap<Record<string, string>, ReadonlySet<string>>();

export function registerTrustedEnvKeys(
  envObj: Record<string, string>,
  keys: readonly string[],
): void {
  TRUSTED_ENV_KEYS.set(envObj, new Set(keys));
}

export function isSensitiveEnvKey(key: string): boolean {
  return SENSITIVE_ENV_PREFIX.test(key) || SENSITIVE_ENV_SUFFIX.test(key);
}

export function isBlockedOverrideEnvKey(key: string): boolean {
  return !VALID_ENV_KEY_RE.test(key) || isSensitiveEnvKey(key) || DANGEROUS_OVERRIDE_ENV.test(key);
}

function buildAllowedEnvSet(allowEnv?: readonly string[]): Set<string> | null {
  if (!allowEnv?.length) return null;
  return new Set(
    allowEnv.filter((k) => VALID_ENV_KEY_RE.test(k) && !/^(?:GIT_|BASH_FUNC_)/i.test(k)),
  );
}

export function editEnvironment(
  extraEnv?: Record<string, string>,
  allowEnv?: readonly string[],
): NodeJS.ProcessEnv {
  const allowed = buildAllowedEnvSet(allowEnv);
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^BASH_FUNC_/i.test(key) || (!allowed?.has(key) && isSensitiveEnvKey(key))) delete env[key];
  }
  if (extraEnv) {
    const trusted = TRUSTED_ENV_KEYS.get(extraEnv);
    for (const [key, value] of Object.entries(extraEnv)) {
      if (VALID_ENV_KEY_RE.test(key) && (!isBlockedOverrideEnvKey(key) || trusted?.has(key))) {
        env[key] = value;
      }
    }
  }
  return { ...env, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "" };
}

function safeLstat(p: string): LStat | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function canonicalPath(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

function readRegularText(filePath: string, maxBytes = MAX_CONFIG_PARSE_BYTES): string | null {
  if (!safeLstat(filePath)?.isFile()) return null;
  try {
    return readBoundedFile(filePath, maxBytes, { truncate: true });
  } catch {
    return null;
  }
}

function hashFileStream(h: Hash, full: string, maxBytes: number): void {
  const fd = fs.openSync(full, "r");
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      h.update("NON_FILE");
      return;
    }
    const buf = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, Math.max(1, maxBytes)));
    let total = 0;
    while (total < maxBytes) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, maxBytes - total), null);
      if (n <= 0) break;
      h.update(buf.subarray(0, n));
      total += n;
    }
    if (st.size > maxBytes || total >= maxBytes) h.update(`:TRUNCATED:${st.size}`);
  } finally {
    fs.closeSync(fd);
  }
}

function hashPathEntry(
  h: Hash,
  label: string,
  full: string,
  state?: HashState,
  maxBytes = MAX_CONTROL_FILE_BYTES,
): void {
  h.update(`${label}\0`);
  const st = safeLstat(full);
  if (!st) {
    h.update("MISSING\0");
    return;
  }
  h.update(`${st.mode}:`);
  try {
    if (st.isSymbolicLink()) {
      if (state) state.symlinkViolation = true;
      h.update(`L:${fs.readlinkSync(full)}`);
    } else if (st.isFile()) hashFileStream(h, full, maxBytes);
    else h.update(st.isDirectory() ? "DIR" : `OTHER:${st.mode}`);
  } catch {
    h.update("UNREADABLE");
  }
  h.update("\0");
}

function hashDirectoryTree(
  h: Hash,
  dirPath: string,
  prefix: string,
  state: HashState,
  depth = 0,
  maxDepth = 5,
): void {
  hashPathEntry(h, `${prefix}/`, dirPath, state);
  if (!safeLstat(dirPath)?.isDirectory() || depth >= maxDepth) return;
  try {
    for (const name of fs.readdirSync(dirPath).sort()) {
      const full = join(dirPath, name);
      const child = `${prefix}/${name}`;
      if (safeLstat(full)?.isDirectory())
        hashDirectoryTree(h, full, child, state, depth + 1, maxDepth);
      else hashPathEntry(h, `H:${child}`, full, state);
    }
  } catch {
    h.update(`UNREADABLE_DIR:${prefix}\0`);
  }
}

function stripIniValue(rawValue: string): string {
  const m = /^\s*(?:"((?:[^"\\]|\\.)*)"|([^#;]*))/.exec(rawValue);
  if (!m) return "";
  return (m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : (m[2] ?? "")).trim();
}

function addConfigRef(
  section: string,
  line: string,
  repoRoot: string,
  cfgDir: string,
  refs: { hooks: string[]; attrs: string[]; includes: string[] },
): void {
  const eq = line.indexOf("=");
  if (eq <= 0) return;
  const key = line.slice(0, eq).trim().toLowerCase();
  const val = stripIniValue(line.slice(eq + 1));
  if (!val) return;
  const expand = (base: string) =>
    val.startsWith("~/") ? resolve(homedir(), val.slice(2)) : resolve(base, val);
  if (section === "core" && key === "hookspath") refs.hooks.push(expand(repoRoot));
  else if (section === "core" && key === "attributesfile") refs.attrs.push(expand(repoRoot));
  else if ((section === "include" || section === "includeif") && key === "path") {
    refs.includes.push(expand(cfgDir));
  }
}

function parseGitConfigRefs(configPath: string, repoRoot: string) {
  const refs = { hooks: [] as string[], attrs: [] as string[], includes: [] as string[] };
  const text = readRegularText(configPath);
  if (!text) return refs;
  const cfgDir = dirname(configPath);
  let section = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const sec = /^\[([a-zA-Z0-9_-]+)(?:\s+"[^"]*")?\]/.exec(line);
    if (sec) section = (sec[1] ?? "").toLowerCase();
    else addConfigRef(section, line, repoRoot, cfgDir, refs);
  }
  return refs;
}

function hashConfigAndIncludes(ctx: WalkCtx, configPath: string, label: string, depth = 0): void {
  const canonical = canonicalPath(configPath);
  if (ctx.visited.has(canonical) || depth > 5) return;
  ctx.visited.add(canonical);
  hashPathEntry(ctx.h, label, configPath, ctx.state);
  const refs = parseGitConfigRefs(configPath, ctx.cwd);
  for (const hp of refs.hooks) hashDirectoryTree(ctx.h, hp, `EXT_HOOKS:${hp}`, ctx.state);
  for (const af of refs.attrs) hashPathEntry(ctx.h, `EXT_ATTR:${af}`, af, ctx.state);
  for (const inc of refs.includes) hashConfigAndIncludes(ctx, inc, `INC:${inc}`, depth + 1);
}

function hashModuleChild(
  ctx: WalkCtx,
  name: string,
  full: string,
  child: string,
  depth: number,
): void {
  const st = safeLstat(full);
  if (!st) ctx.h.update(`MOD:${child}\0UNREADABLE\0`);
  else if (st.isSymbolicLink() || name === "HEAD")
    hashPathEntry(ctx.h, `MOD:${child}`, full, ctx.state);
  else if (name === "config" || name === "config.worktree")
    hashConfigAndIncludes(ctx, full, `MOD:${child}`);
  else if (name === "index")
    hashPathEntry(ctx.h, `MOD:${child}`, full, ctx.state, MAX_INDEX_FILE_BYTES);
  else if (name === "hooks" || name === "info")
    hashDirectoryTree(ctx.h, full, `MOD:${child}`, ctx.state, 0, 4);
  else if (st.isDirectory() && name !== "objects" && name !== "logs")
    hashModulesTree(ctx, full, child, depth + 1);
}

function hashModulesTree(ctx: WalkCtx, dirPath: string, prefix: string, depth = 0): void {
  hashPathEntry(ctx.h, `${prefix}/`, dirPath, ctx.state);
  if (!safeLstat(dirPath)?.isDirectory() || depth >= 6) return;
  try {
    for (const name of fs.readdirSync(dirPath).sort()) {
      hashModuleChild(ctx, name, join(dirPath, name), `${prefix}/${name}`, depth);
    }
  } catch {
    ctx.h.update(`UNREADABLE_MOD:${prefix}\0`);
  }
}

function resolveGitDirsFs(cwd: string): { gitDirs: string[]; symlinkViolation: boolean } {
  const dotGit = join(cwd, ".git");
  const st = safeLstat(dotGit);
  if (!st) return { gitDirs: [], symlinkViolation: false };
  if (st.isSymbolicLink()) return { gitDirs: [], symlinkViolation: true };
  if (st.isDirectory()) return { gitDirs: [dotGit], symlinkViolation: false };
  if (!st.isFile()) return { gitDirs: [], symlinkViolation: false };
  const match = /^gitdir:\s*(.+)$/m.exec(readRegularText(dotGit, 64 * 1024) ?? "");
  if (!match?.[1]) return { gitDirs: [], symlinkViolation: false };
  const gitDir = resolve(cwd, match[1].trim());
  const commonRaw = readRegularText(join(gitDir, "commondir"), 64 * 1024)?.trim();
  return {
    gitDirs: commonRaw ? [gitDir, resolve(gitDir, commonRaw)] : [gitDir],
    symlinkViolation: false,
  };
}

function inspectGitControlState(cwd: string, gitDirs?: string[]) {
  const state: HashState = { symlinkViolation: false };
  let resolvedDirs = gitDirs ?? [];
  if (resolvedDirs.length === 0) {
    const fsDirs = resolveGitDirsFs(cwd);
    if (fsDirs.symlinkViolation) state.symlinkViolation = true;
    resolvedDirs = fsDirs.gitDirs;
  }
  const execHash = createHash("sha256");
  const replaceHash = createHash("sha256");
  const headHash = createHash("sha256");
  const indexHash = createHash("sha256");
  const ctx: WalkCtx = { h: execHash, cwd, state, visited: new Set() };

  hashPathEntry(execHash, "DOTGIT", join(cwd, ".git"), state);
  for (const gitDir of [...new Set(resolvedDirs.map(canonicalPath))].sort()) {
    for (const h of [execHash, replaceHash, headHash, indexHash]) h.update(`GITDIR:${gitDir}\0`);
    hashConfigAndIncludes(ctx, join(gitDir, "config"), "F:config");
    hashConfigAndIncludes(ctx, join(gitDir, "config.worktree"), "F:config.worktree");
    for (const rel of [
      join("info", "exclude"),
      join("info", "attributes"),
      join("objects", "info", "alternates"),
      join("refs", "remotes", "origin", "HEAD"),
    ]) {
      hashPathEntry(execHash, `F:${rel}`, join(gitDir, rel), state);
    }
    hashDirectoryTree(execHash, join(gitDir, "hooks"), "HOOKS", state);
    hashModulesTree(ctx, join(gitDir, "modules"), "MODULES");
    hashDirectoryTree(replaceHash, join(gitDir, "refs", "replace"), "REPLACE", state, 0, 6);
    hashPathEntry(headHash, "F:HEAD", join(gitDir, "HEAD"), state);
    hashPathEntry(indexHash, "F:index", join(gitDir, "index"), state, MAX_INDEX_FILE_BYTES);
  }
  const execControlDigest = execHash.digest("hex");
  const replaceRefsDigest = replaceHash.digest("hex");
  const headFileDigest = headHash.digest("hex");
  const indexDigest = indexHash.digest("hex");
  const combinedDigest = createHash("sha256")
    .update(`${execControlDigest}\0${replaceRefsDigest}\0${headFileDigest}\0${indexDigest}`)
    .digest("hex");
  return {
    combinedDigest,
    execControlDigest,
    replaceRefsDigest,
    headFileDigest,
    indexDigest,
    symlinkViolation: state.symlinkViolation,
  };
}

type GitControlSnapshot = ReturnType<typeof inspectGitControlState>;

/** Pure-FS hash of Git control files (`.git`, config, hooks, index, replace refs, modules, etc.). */
export function hashGitControlState(cwd: string, gitDirs?: string[]): string {
  return inspectGitControlState(cwd, gitDirs).combinedDigest;
}

function findPackedRef(packedPath: string, refName: string): string | null {
  const packed = readRegularText(packedPath, MAX_CONTROL_FILE_BYTES);
  if (!packed) return null;
  for (const line of packed.split(/\r?\n/)) {
    const sp = line.indexOf(" ");
    if (
      sp > 0 &&
      !line.startsWith("#") &&
      !line.startsWith("^") &&
      line.slice(sp + 1).trim() === refName
    ) {
      const sha = line.slice(0, sp).trim();
      if (SHA_RE.test(sha)) return sha.toLowerCase();
    }
  }
  return null;
}

function resolveHeadShaFs(gitDir: string, gitCommonDir: string): string | null {
  const headText = readRegularText(join(gitDir, "HEAD"), 4096)?.trim();
  if (!headText) return null;
  if (SHA_RE.test(headText)) return headText.toLowerCase();
  if (!headText.startsWith("ref:")) return null;
  const refName = headText.slice(4).trim();
  if (!refName || refName.startsWith("/") || refName.includes("..") || refName.includes("\0"))
    return null;
  for (const base of [gitDir, gitCommonDir]) {
    const loose = readRegularText(join(base, refName), 4096)?.trim();
    if (loose && SHA_RE.test(loose)) return loose.toLowerCase();
  }
  return findPackedRef(join(gitCommonDir, "packed-refs"), refName);
}

function fingerprintEntry(
  full: string,
  state?: HashState,
  maxBytes = MAX_CONTROL_FILE_BYTES,
): string {
  const h = createHash("sha256");
  hashPathEntry(h, "E", full, state, maxBytes);
  return h.digest("hex");
}

function scanProtectedTree(
  rootPath: string,
  rel: string,
  entries: Map<string, string>,
  state: HashState,
  depth = 0,
): void {
  const st = safeLstat(rootPath);
  if (!st) return;
  if (st.isSymbolicLink() || st.isFile()) {
    if (st.isSymbolicLink()) state.symlinkViolation = true;
    entries.set(rel, fingerprintEntry(rootPath, state));
    return;
  }
  if (!st.isDirectory() || depth >= 8) return;
  entries.set(`${rel}/`, "DIR");
  try {
    for (const name of fs.readdirSync(rootPath).sort()) {
      scanProtectedTree(join(rootPath, name), `${rel}/${name}`, entries, state, depth + 1);
    }
  } catch {
    entries.set(`${rel}/`, "UNREADABLE");
  }
}

function hasAncestorSymlink(cwd: string, relPath: string): boolean {
  let cur = cwd;
  for (const part of relPath.split("/").filter(Boolean)) {
    cur = join(cur, part);
    const st = safeLstat(cur);
    if (!st) return false;
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

function scanGithubRoot(
  full: string,
  name: string,
  entries: Map<string, string>,
  state: HashState,
): void {
  const st = safeLstat(full);
  if (st?.isSymbolicLink()) {
    state.symlinkViolation = true;
    entries.set(name, fingerprintEntry(full, state));
    return;
  }
  if (!st?.isDirectory()) return;
  for (const sub of fs.readdirSync(full).sort()) {
    if (GITHUB_PROTECTED_CHILDREN.has(sub.toLowerCase())) {
      scanProtectedTree(join(full, sub), `${name}/${sub}`, entries, state);
    }
  }
}

function inspectProtectedPaths(cwd: string, trackedPaths: readonly string[]) {
  const state: HashState = { symlinkViolation: false };
  const entries = new Map<string, string>();
  try {
    for (const name of fs.readdirSync(cwd).sort()) {
      const lower = name.toLowerCase();
      if (lower === ".github") scanGithubRoot(join(cwd, name), name, entries, state);
      else if (TOP_LEVEL_PROTECTED_NAMES.has(lower))
        scanProtectedTree(join(cwd, name), name, entries, state);
    }
  } catch {
    entries.set(".", "UNREADABLE");
  }
  for (const rel of trackedPaths) {
    if (hasAncestorSymlink(cwd, rel)) state.symlinkViolation = true;
    entries.set(`TRACKED:${rel}`, fingerprintEntry(join(cwd, rel), state));
  }
  const h = createHash("sha256");
  for (const key of [...entries.keys()].sort()) h.update(`${key}\0${entries.get(key) ?? ""}\0`);
  return { digest: h.digest("hex"), entries, symlinkViolation: state.symlinkViolation };
}

function parseRawDiffZ(output: string): Map<string, RawDiffEntry> {
  const result = new Map<string, RawDiffEntry>();
  if (!output) return result;
  const tokens = output.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const header = tokens[i++] ?? "";
    if (!header.startsWith(":")) continue;
    const parts = header.slice(1).split(" ");
    const status = parts[4] ?? "";
    const first = tokens[i++] ?? "";
    const target = status.startsWith("R") || status.startsWith("C") ? (tokens[i++] ?? "") : first;
    if (target) result.set(target, { newMode: parts[1] ?? "", newSha: parts[3] ?? "", status });
  }
  return result;
}

const parseNulList = (output: string): string[] =>
  output ? output.split("\0").filter(Boolean) : [];

async function captureWorktreeState(cwd: string, git: GitRunner, dl?: number) {
  const worktreeChanged = parseRawDiffZ(await git(["diff", ...RAW_DIFF_FLAGS, "HEAD", "--"], dl));
  const cachedChanged = parseRawDiffZ(await git(["diff", "--cached", ...RAW_DIFF_FLAGS, "--"], dl));
  const untrackedFiles = parseNulList(
    await git(["ls-files", "--others", "--exclude-standard", "-z"], dl),
  );
  const worktreeFingerprints = new Map<string, string>();
  const cachedFingerprints = new Map<string, string>();
  const h = createHash("sha256");
  for (const p of [...worktreeChanged.keys()].sort()) {
    const fp = fingerprintEntry(join(cwd, p), undefined, MAX_WORKTREE_HASH_BYTES);
    worktreeFingerprints.set(p, fp);
    const e = worktreeChanged.get(p);
    h.update(`WT:${p}\0${e?.status ?? ""}\0${e?.newMode ?? ""}\0${fp}\0`);
  }
  for (const p of [...cachedChanged.keys()].sort()) {
    const e = cachedChanged.get(p);
    const fp = `${e?.status ?? ""}\0${e?.newSha ?? ""}`;
    cachedFingerprints.set(p, fp);
    h.update(`IDX:${p}\0${fp}\0`);
  }
  // Only names of new files count. Existing untracked file edits alone are insufficient proof.
  for (const p of [...untrackedFiles].sort()) h.update(`U:${p}\0`);
  return {
    worktreeChanged,
    worktreeFingerprints,
    cachedChanged,
    cachedFingerprints,
    untrackedFiles,
    stateHash: h.digest("hex"),
  };
}

type WorktreeState = Awaited<ReturnType<typeof captureWorktreeState>>;

function collectMapDiffs(a: Map<string, string>, b: Map<string, string>, out: Set<string>): void {
  for (const [k, v] of b) if (a.get(k) !== v) out.add(k);
  for (const k of a.keys()) if (!b.has(k)) out.add(k);
}

function collectTouchedPaths(
  before: WorktreeState,
  after: WorktreeState,
  beforeUntracked: ReadonlySet<string>,
): string[] {
  const touched = new Set<string>();
  collectMapDiffs(before.worktreeFingerprints, after.worktreeFingerprints, touched);
  collectMapDiffs(before.cachedFingerprints, after.cachedFingerprints, touched);
  for (const p of after.untrackedFiles) if (!beforeUntracked.has(p)) touched.add(p);
  return [...touched].sort();
}

function isPathSymlinkOrEscape(
  cwd: string,
  realRoot: string,
  rel: string,
  wt: Map<string, RawDiffEntry>,
  cached: Map<string, RawDiffEntry>,
): boolean {
  if (wt.get(rel)?.newMode === "120000" || cached.get(rel)?.newMode === "120000") return true;
  if (hasAncestorSymlink(cwd, rel)) return true;
  const full = join(cwd, rel);
  try {
    return (
      fs.lstatSync(full).isSymbolicLink() || !isPathInsideRoot(realRoot, fs.realpathSync(full))
    );
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT"
      ? !isPathInsideRoot(realRoot, resolveRealPathLexical(cwd, rel))
      : true;
  }
}

function compileGlobMatcher(pattern: string): (target: string) => boolean {
  const collapsed = pattern.replace(/\*+/g, (m) => (m.length >= 2 ? "**" : "*"));
  const rx = collapsed
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "\0D")
    .replace(/\*\*/g, "\0A")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replaceAll("\0D", "(?:.*/)?")
    .replaceAll("\0A", ".*");
  const re = new RegExp(`^${rx}$`);
  return (target: string) => re.test(target);
}

function normalizeAllowedPath(realRoot: string, raw: string): string | null {
  let norm = raw.trim().replaceAll("\\", "/");
  if (!norm) return null;
  if (isAbsolute(norm)) {
    const rel = relative(realRoot, resolve(norm)).replaceAll(sep, "/");
    if (rel.startsWith("..") || isAbsolute(rel)) return null;
    norm = rel;
  }
  norm = norm.replace(/^\.\//, "").replace(/\/+$/, "");
  if (norm === ".") return ".";
  return norm && !norm.split("/").includes("..") ? norm : null;
}

function buildAllowedMatcher(cwd: string, allowedPaths: readonly string[]): (p: string) => boolean {
  const prefixes: string[] = [];
  const globs: Array<(p: string) => boolean> = [];
  let allowAll = false;
  const realRoot = canonicalPath(cwd);
  for (const raw of allowedPaths) {
    const norm = normalizeAllowedPath(realRoot, raw);
    if (!norm) continue;
    if (norm === ".") allowAll = true;
    else if (/[*?]/.test(norm)) globs.push(compileGlobMatcher(norm));
    else prefixes.push(norm);
  }
  return (relPath: string) => {
    if (allowAll) return true;
    const clean = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
    return (
      prefixes.some((p) => clean === p || clean.startsWith(`${p}/`)) ||
      globs.some((fn) => fn(clean))
    );
  };
}

function extractFilterDisableFlags(configNullOutput: string): string[] {
  const names = new Set<string>(["lfs"]);
  for (const entry of configNullOutput.split("\0")) {
    const match = /^filter\.(.+)\.(?:clean|smudge|process)$/i.exec(entry.split("\n", 1)[0] ?? "");
    if (match?.[1]) names.add(match[1]);
  }
  return [...names].flatMap((n) => [
    "-c",
    `filter.${n}.clean=`,
    "-c",
    `filter.${n}.smudge=`,
    "-c",
    `filter.${n}.process=`,
  ]);
}

const refuse = (reason: string, failureCode: DriverFailureCode): Refusal => ({
  reason,
  failureCode,
});

const gitProtected = (git: GitRunner, args: string[], dl?: number) =>
  git([...args, "--", ...ALL_PROTECTED_PATHSPECS], dl);

async function captureBeforeSnapshot(
  cwd: string,
  git: GitRunner,
  onFilters: (flags: string[]) => void,
) {
  const gitDir = resolve(cwd, (await git(["rev-parse", "--git-dir"])).trim());
  const gitCommonDir = resolve(cwd, (await git(["rev-parse", "--git-common-dir"])).trim());
  const gitDirs = [gitDir, gitCommonDir];
  const flt = await git(
    ["config", "--null", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"],
    undefined,
    true,
  );
  onFilters(extractFilterDisableFlags(flt));
  const gitControl = inspectGitControlState(cwd, gitDirs);
  const trackedProtectedPaths = parseNulList(await gitProtected(git, ["ls-files", "-z"]));
  const protectedFs = inspectProtectedPaths(cwd, trackedProtectedPaths);
  const head = (await git(["rev-parse", "--verify", "HEAD"])).trim();
  const extraTop = await git(["ls-files", "--others", "-z", "--", ...TOP_PROTECTED_PATHSPECS]);
  const extraAllSet = new Set(
    parseNulList(await gitProtected(git, ["ls-files", "--others", "-z"])),
  );
  const protectedIndexFlags = await gitProtected(git, ["ls-files", "-v", "-z"]);
  const protectedDiffHead = await gitProtected(git, ["diff", ...RAW_DIFF_FLAGS, "HEAD"]);
  const protectedDiffCached = await gitProtected(git, ["diff", "--cached", ...RAW_DIFF_FLAGS]);
  const worktree = await captureWorktreeState(cwd, git);
  return {
    gitDir,
    gitCommonDir,
    gitDirs,
    gitControl,
    trackedProtectedPaths,
    protectedFs,
    head,
    extraTop,
    extraAllSet,
    protectedIndexFlags,
    protectedDiffHead,
    protectedDiffCached,
    worktree,
    untrackedSet: new Set(worktree.untrackedFiles),
  };
}

type BeforeSnapshot = Awaited<ReturnType<typeof captureBeforeSnapshot>>;

/** R2 [P0 Option A]: Pure-FS verification BEFORE any post-fix `git` subprocess runs. */
function verifyPureFsPostFix(cwd: string, before: BeforeSnapshot) {
  const afterControl = inspectGitControlState(cwd, before.gitDirs);
  const fail = (r: string, c: DriverFailureCode) => ({ afterControl, refusal: refuse(r, c) });
  if (afterControl.symlinkViolation)
    return fail("Git control files changed during fix (symlink rejected)", "control_state_changed");
  if (before.gitControl.execControlDigest !== afterControl.execControlDigest)
    return fail("Git control files changed during fix", "control_state_changed");
  const afterProt = inspectProtectedPaths(cwd, before.trackedProtectedPaths);
  if (afterProt.symlinkViolation)
    return fail("Protected path symlink rejected", "symlink_violation");
  if (before.protectedFs.digest !== afterProt.digest) {
    const isNew = [...afterProt.entries.keys()].some(
      (k) => !k.startsWith("TRACKED:") && !before.protectedFs.entries.has(k),
    );
    return fail(
      isNew
        ? "Untracked CI configuration requires manual review"
        : "CI configuration changed during fix",
      "protected_edit",
    );
  }
  if (before.gitControl.replaceRefsDigest !== afterControl.replaceRefsDigest)
    return fail("Git replace refs changed during fix", "protected_edit");
  const afterHeadFs = resolveHeadShaFs(before.gitDir, before.gitCommonDir);
  if (afterHeadFs !== null && afterHeadFs !== before.head.toLowerCase())
    return fail("HEAD changed during fix", "control_state_changed");
  if (before.gitControl.headFileDigest !== afterControl.headFileDigest)
    return fail("Git control files changed during fix", "control_state_changed");
  return { afterControl, refusal: null };
}

async function verifyGitPostFix(
  cwd: string,
  before: BeforeSnapshot,
  afterControl: GitControlSnapshot,
  git: GitRunner,
  dl: number,
  allowedPaths?: readonly string[],
): Promise<Refusal | null> {
  if (before.head !== (await git(["rev-parse", "--verify", "HEAD"], dl)).trim())
    return refuse("HEAD changed during fix", "control_state_changed");
  if (
    before.protectedDiffCached !==
    (await gitProtected(git, ["diff", "--cached", ...RAW_DIFF_FLAGS], dl))
  )
    return refuse("CI configuration changed during fix (staged)", "protected_edit");
  if (before.protectedIndexFlags !== (await gitProtected(git, ["ls-files", "-v", "-z"], dl)))
    return refuse("CI configuration index flags changed during fix", "protected_edit");
  if (before.gitControl.indexDigest !== afterControl.indexDigest)
    return refuse("Git control files changed during fix", "control_state_changed");
  if (
    before.protectedDiffHead !== (await gitProtected(git, ["diff", ...RAW_DIFF_FLAGS, "HEAD"], dl))
  )
    return refuse("CI configuration changed during fix", "protected_edit");
  if (
    parseNulList(await gitProtected(git, ["ls-files", "--others", "-z"], dl)).some(
      (p) => !before.extraAllSet.has(p),
    )
  ) {
    return refuse("Untracked CI configuration requires manual review", "protected_edit");
  }
  const after = await captureWorktreeState(cwd, git, dl);
  const touched = collectTouchedPaths(before.worktree, after, before.untrackedSet);
  const realRoot = canonicalPath(cwd);
  const allPaths = [
    ...new Set([
      ...touched,
      ...after.worktreeChanged.keys(),
      ...after.cachedChanged.keys(),
      ...after.untrackedFiles,
    ]),
  ];
  const bad = allPaths.find((rel) =>
    isPathSymlinkOrEscape(cwd, realRoot, rel, after.worktreeChanged, after.cachedChanged),
  );
  if (bad !== undefined)
    return refuse(`Symlink or path escape rejected: ${bad}`, "symlink_violation");
  if (allowedPaths !== undefined) {
    const isAllowed = buildAllowedMatcher(cwd, allowedPaths);
    const outside = touched.find((p) => !isAllowed(p));
    if (outside !== undefined)
      return refuse(`Modified path outside allowedPaths: ${outside}`, "outside_allowed_paths");
  }
  return before.worktree.stateHash === after.stateHash
    ? refuse("No verifiable worktree edits", "no_changes")
    : null;
}

function finalizeStreamOutcome(
  options: DriverInvocation,
  binary: string,
): { reason: string; error: string | null } {
  let reason = `${binary} CLI completed`;
  try {
    const finished = options.finish?.();
    if (finished) reason = finished;
  } catch (err) {
    return { reason, error: redact(err instanceof Error ? err.message : String(err)) };
  }
  const err = options.getStreamError?.();
  return { reason, error: err ? redact(err) : null };
}

function preFixRefusal(before: BeforeSnapshot): Refusal | null {
  if (before.gitControl.symlinkViolation)
    return refuse("Git control path symlink rejected before fix", "control_state_changed");
  if (before.protectedFs.symlinkViolation)
    return refuse("Protected path symlink rejected before fix", "symlink_violation");
  if (before.extraTop)
    return refuse("Untracked CI configuration requires manual review", "protected_edit");
  return null;
}

function checkProcessOutcome(
  result: Awaited<ReturnType<typeof runProcess>>,
  options: DriverInvocation,
): Refusal | null {
  if (!result.cancelled && !result.timedOut && result.exitCode === 0) return null;
  options.onFlush?.();
  if (result.cancelled) return refuse(`${options.binary} aborted`, "aborted");
  if (result.timedOut)
    return refuse(`${options.binary} CLI timeout after ${options.timeoutSeconds}s`, "timeout");
  return refuse(`${options.binary} exited ${result.exitCode}`, "nonzero_exit");
}

export async function invokeFixer(
  context: FixContext,
  options: DriverInvocation,
): Promise<DriverResult> {
  const startedAt = performance.now();
  const { binary, timeoutSeconds, signal } = options;
  const elapsed = () => Math.max(0, Math.round(performance.now() - startedAt));
  const refused = (
    reason: string,
    failureCode: DriverFailureCode,
    driverLog = "",
    costUsd?: number,
  ): DriverResult => ({
    applied: false,
    reason,
    driverLog,
    durationMs: elapsed(),
    failureCode,
    ...(costUsd !== undefined ? { costUsd } : {}),
  });

  if (signal?.aborted) return refused(`${binary} aborted before start`, "aborted");
  if (!which(binary)) return refused(`${binary} CLI not found in PATH`, "unavailable");

  const deadline = startedAt + timeoutSeconds * 1000;
  const gitEnv = editEnvironment();
  const agentEnv = editEnvironment(options.extraEnv, options.allowEnv);
  const cwd = context.repoRoot;
  let filterFlags = extractFilterDisableFlags("");

  const remaining = (dl = deadline) => {
    const ms = dl - performance.now();
    if (ms <= 0) throw new Error(`${binary} CLI timeout after ${timeoutSeconds}s`);
    return ms;
  };
  const git: GitRunner = async (args, dl = deadline, allowExitOne = false) => {
    const r = await runProcess("git", [...BASE_GIT_FLAGS, ...filterFlags, ...args], {
      env: gitEnv,
      cwd,
      signal,
      timeoutMs: remaining(dl),
    });
    if (r.exitCode !== 0 && !(allowExitOne && r.exitCode === 1)) {
      throw new Error(`Cannot verify Git worktree (${args[0]}, exit ${r.exitCode})`);
    }
    return r.stdout;
  };

  try {
    const before = await captureBeforeSnapshot(cwd, git, (f) => {
      filterFlags = f;
    });
    const preRefusal = preFixRefusal(before);
    if (preRefusal) return refused(preRefusal.reason, preRefusal.failureCode);

    const result = await runProcess(binary, options.args, {
      cwd,
      env: agentEnv,
      stdin: options.stdin,
      signal,
      timeoutMs: remaining(),
      onStdout: options.onStdout,
    });
    const driverLog = redact(result.stdout + result.stderr).slice(-2000);
    const procRefusal = checkProcessOutcome(result, options);
    if (procRefusal) return refused(procRefusal.reason, procRefusal.failureCode, driverLog);

    const stream = finalizeStreamOutcome(options, binary);
    const costUsd = options.getCostUsd?.();
    if (stream.error) return refused(stream.error, "stream_error", driverLog, costUsd);

    const fsCheck = verifyPureFsPostFix(cwd, before);
    if (fsCheck.refusal)
      return refused(fsCheck.refusal.reason, fsCheck.refusal.failureCode, driverLog, costUsd);

    // R7: Dedicated post-fix verification grace budget after clean agent exit.
    const verifyDeadline = Math.max(deadline, performance.now() + POST_FIX_VERIFY_GRACE_MS);
    const gitRefusal = await verifyGitPostFix(
      cwd,
      before,
      fsCheck.afterControl,
      git,
      verifyDeadline,
      options.allowedPaths,
    );
    if (gitRefusal) return refused(gitRefusal.reason, gitRefusal.failureCode, driverLog, costUsd);

    return {
      applied: true,
      reason: redact(stream.reason),
      driverLog,
      durationMs: elapsed(),
      failureCode: "ok",
      ...(costUsd !== undefined ? { costUsd } : {}),
    };
  } catch (error) {
    if (signal?.aborted) return refused(`${binary} aborted`, "aborted");
    const msg = redact(String(error));
    return refused(msg, /timeout/i.test(msg) ? "timeout" : "spawn_error");
  }
}
