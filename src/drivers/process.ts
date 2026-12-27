// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { runProcess } from "../core/executor.js";
import { isPathInsideRoot, readBoundedFile, resolveRealPathLexical } from "../core/fs-guard.js";
import type { FixContext } from "../core/models.js";
import { redact, which } from "../util.js";
import { OTHER_CI_FILES } from "./ci-files.js";
import type { DriverFailureCode, DriverResult } from "./types.js";
import { runInIsolatedWorktree } from "./worktree.js";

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

const TOP_PROTECTED = [
  ".github/workflows",
  ".github/actions",
  ".gitlab-ci.yml",
  "bitbucket-pipelines.yml",
  ...OTHER_CI_FILES,
  ".pulse.yml",
  ".pulse.yaml",
  ".gitmodules",
  ".gitignore",
  ".gitattributes",
  ".githooks",
  ".husky",
  "POLICY.md",
];
const TOP_SPECS = TOP_PROTECTED.map((p) => `:(top,icase,literal)${p}`);
const ALL_SPECS = [
  ...TOP_SPECS,
  ...["**/.gitignore", "**/.gitattributes", "**/POLICY.md"].map((p) => `:(top,icase,glob)${p}`),
];
const TOP_NAMES = new Set(
  TOP_PROTECTED.filter((p) => !p.includes("/")).map((p) => p.toLowerCase()),
);
const GH_CHILDREN = new Set(["workflows", "actions"]);
const RAW_DIFF = ["--raw", "-z", "--no-renames", "--no-ext-diff", "--no-textconv"] as const;
const BASE_GIT = [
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

const HASH_CHUNK = 64 * 1024;
const MAX_CTRL = 4 * 1024 * 1024;
const MAX_IDX = 32 * 1024 * 1024;
const MAX_WT = 64 * 1024 * 1024;
const GRACE_MS = 15_000;
const SHA_RE = /^[0-9a-f]{40,64}$/i;

type Hash = ReturnType<typeof createHash>;
type GitRunner = (args: string[], dl?: number, allowExitOne?: boolean) => Promise<string>;
type WalkCtx = { h: Hash; cwd: string; sym: { hit: boolean }; visited: Set<string> };
type Refusal = { reason: string; failureCode: DriverFailureCode };
type DiffEntry = { newMode: string; newSha: string; status: string };

const TRUSTED_ENV = new WeakMap<Record<string, string>, ReadonlySet<string>>();
export const registerTrustedEnvKeys = (
  envObj: Record<string, string>,
  keys: readonly string[],
): void => {
  TRUSTED_ENV.set(envObj, new Set(keys));
};
const isSensitiveEnvKey = (k: string): boolean =>
  SENSITIVE_ENV_PREFIX.test(k) || SENSITIVE_ENV_SUFFIX.test(k);
export const isBlockedOverrideEnvKey = (k: string): boolean =>
  !VALID_ENV_KEY_RE.test(k) || isSensitiveEnvKey(k) || DANGEROUS_OVERRIDE_ENV.test(k);

export function editEnvironment(
  extraEnv?: Record<string, string>,
  allowEnv?: readonly string[],
): NodeJS.ProcessEnv {
  const allowed = allowEnv?.length
    ? new Set(allowEnv.filter((k) => VALID_ENV_KEY_RE.test(k) && !/^(?:GIT_|BASH_FUNC_)/i.test(k)))
    : null;
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^BASH_FUNC_/i.test(key) || (!allowed?.has(key) && isSensitiveEnvKey(key))) delete env[key];
  }
  if (extraEnv) {
    const trusted = TRUSTED_ENV.get(extraEnv);
    for (const [k, v] of Object.entries(extraEnv)) {
      if (VALID_ENV_KEY_RE.test(k) && (!isBlockedOverrideEnvKey(k) || trusted?.has(k))) env[k] = v;
    }
  }
  return { ...env, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "" };
}

const lstat = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false }) ?? null;
const canon = (d: string) => {
  try {
    return fs.realpathSync(d);
  } catch {
    return resolve(d);
  }
};
const readText = (p: string, max = 1024 * 1024): string | null => {
  if (!lstat(p)?.isFile()) return null;
  try {
    return readBoundedFile(p, max, { truncate: true });
  } catch {
    return null;
  }
};

function hashEntry(
  h: Hash,
  label: string,
  full: string,
  sym?: { hit: boolean },
  max = MAX_CTRL,
): void {
  h.update(`${label}\0`);
  const st = lstat(full);
  if (!st) return void h.update("MISSING\0");
  h.update(`${st.mode}:`);
  try {
    if (st.isSymbolicLink()) {
      if (sym) sym.hit = true;
      h.update(`L:${fs.readlinkSync(full)}`);
    } else if (st.isFile()) {
      const fd = fs.openSync(full, "r");
      try {
        const fst = fs.fstatSync(fd);
        if (!fst.isFile()) h.update("NON_FILE");
        else {
          const buf = Buffer.allocUnsafe(Math.min(HASH_CHUNK, Math.max(1, max)));
          let tot = 0;
          while (tot < max) {
            const n = fs.readSync(fd, buf, 0, Math.min(buf.length, max - tot), null);
            if (n <= 0) break;
            h.update(buf.subarray(0, n));
            tot += n;
          }
          if (fst.size > max || tot >= max) h.update(`:TRUNCATED:${fst.size}`);
        }
      } finally {
        fs.closeSync(fd);
      }
    } else h.update(st.isDirectory() ? "DIR" : `OTHER:${st.mode}`);
  } catch {
    h.update("UNREADABLE");
  }
  h.update("\0");
}

function hashTree(
  h: Hash,
  dir: string,
  prefix: string,
  sym: { hit: boolean },
  depth = 0,
  maxDepth = 5,
): void {
  hashEntry(h, `${prefix}/`, dir, sym);
  if (!lstat(dir)?.isDirectory() || depth >= maxDepth) return;
  try {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = join(dir, name);
      if (lstat(full)?.isDirectory())
        hashTree(h, full, `${prefix}/${name}`, sym, depth + 1, maxDepth);
      else hashEntry(h, `H:${prefix}/${name}`, full, sym);
    }
  } catch {
    h.update(`UNREADABLE_DIR:${prefix}\0`);
  }
}

function hashConfig(ctx: WalkCtx, cfgPath: string, label: string, depth = 0): void {
  const c = canon(cfgPath);
  if (ctx.visited.has(c) || depth > 5) return;
  ctx.visited.add(c);
  hashEntry(ctx.h, label, cfgPath, ctx.sym);
  const text = readText(cfgPath);
  if (!text) return;
  let section = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const sec = /^\[([a-zA-Z0-9_-]+)(?:\s+"[^"]*")?\]/.exec(line);
    if (sec) {
      section = (sec[1] ?? "").toLowerCase();
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const m = /^\s*(?:"((?:[^"\\]|\\.)*)"|([^#;]*))/.exec(line.slice(eq + 1));
    const val = m ? (m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : (m[2] ?? "")).trim() : "";
    if (!val) continue;
    const exp = (base: string) =>
      val.startsWith("~/") ? resolve(homedir(), val.slice(2)) : resolve(base, val);
    if (section === "core" && key === "hookspath")
      hashTree(ctx.h, exp(ctx.cwd), `EXT_HOOKS:${exp(ctx.cwd)}`, ctx.sym);
    else if (section === "core" && key === "attributesfile")
      hashEntry(ctx.h, `EXT_ATTR:${exp(ctx.cwd)}`, exp(ctx.cwd), ctx.sym);
    else if ((section === "include" || section === "includeif") && key === "path") {
      const inc = exp(dirname(cfgPath));
      hashConfig(ctx, inc, `INC:${inc}`, depth + 1);
    }
  }
}

function hashModules(ctx: WalkCtx, dir: string, prefix: string, depth = 0): void {
  hashEntry(ctx.h, `${prefix}/`, dir, ctx.sym);
  if (!lstat(dir)?.isDirectory() || depth >= 6) return;
  try {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = join(dir, name);
      const st = lstat(full);
      const child = `${prefix}/${name}`;
      if (!st) ctx.h.update(`MOD:${child}\0UNREADABLE\0`);
      else if (st.isSymbolicLink() || name === "HEAD")
        hashEntry(ctx.h, `MOD:${child}`, full, ctx.sym);
      else if (name === "config" || name === "config.worktree")
        hashConfig(ctx, full, `MOD:${child}`);
      else if (name === "index") hashEntry(ctx.h, `MOD:${child}`, full, ctx.sym, MAX_IDX);
      else if (name === "hooks" || name === "info")
        hashTree(ctx.h, full, `MOD:${child}`, ctx.sym, 0, 4);
      else if (st.isDirectory() && name !== "objects" && name !== "logs")
        hashModules(ctx, full, child, depth + 1);
    }
  } catch {
    ctx.h.update(`UNREADABLE_MOD:${prefix}\0`);
  }
}

function inspectControlState(cwd: string, gitDirs?: string[]) {
  const sym = { hit: false };
  let dirs = gitDirs ?? [];
  if (!dirs.length) {
    const dg = join(cwd, ".git");
    const st = lstat(dg);
    if (st?.isSymbolicLink()) sym.hit = true;
    else if (st?.isDirectory()) dirs = [dg];
    else if (st?.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readText(dg, 64 * 1024) ?? "");
      if (m?.[1]) {
        const gd = resolve(cwd, m[1].trim());
        const cm = readText(join(gd, "commondir"), 64 * 1024)?.trim();
        dirs = cm ? [gd, resolve(gd, cm)] : [gd];
      }
    }
  }
  const [execH, repH, headH, idxH] = [0, 1, 2, 3].map(() => createHash("sha256")) as [
    Hash,
    Hash,
    Hash,
    Hash,
  ];
  const ctx: WalkCtx = { h: execH, cwd, sym, visited: new Set() };
  hashEntry(execH, "DOTGIT", join(cwd, ".git"), sym);
  for (const gd of [...new Set(dirs.map(canon))].sort()) {
    for (const h of [execH, repH, headH, idxH]) h.update(`GITDIR:${gd}\0`);
    hashConfig(ctx, join(gd, "config"), "F:config");
    hashConfig(ctx, join(gd, "config.worktree"), "F:config.worktree");
    for (const rel of [
      "info/exclude",
      "info/attributes",
      "objects/info/alternates",
      "refs/remotes/origin/HEAD",
    ]) {
      hashEntry(execH, `F:${rel}`, join(gd, rel), sym);
    }
    hashTree(execH, join(gd, "hooks"), "HOOKS", sym);
    hashModules(ctx, join(gd, "modules"), "MODULES");
    hashTree(repH, join(gd, "refs", "replace"), "REPLACE", sym, 0, 6);
    hashEntry(headH, "F:HEAD", join(gd, "HEAD"), sym);
    hashEntry(idxH, "F:index", join(gd, "index"), sym, MAX_IDX);
  }
  const [exec, rep, head, idx] = [
    execH.digest("hex"),
    repH.digest("hex"),
    headH.digest("hex"),
    idxH.digest("hex"),
  ];
  return {
    combined: createHash("sha256").update(`${exec}\0${rep}\0${head}\0${idx}`).digest("hex"),
    exec,
    rep,
    head,
    idx,
    sym: sym.hit,
  };
}

export const hashGitControlState = (cwd: string, gitDirs?: string[]): string =>
  inspectControlState(cwd, gitDirs).combined;

function resolveHeadFs(gitDir: string, commonDir: string): string | null {
  const head = readText(join(gitDir, "HEAD"), 4096)?.trim();
  if (!head) return null;
  if (SHA_RE.test(head)) return head.toLowerCase();
  if (!head.startsWith("ref:")) return null;
  const ref = head.slice(4).trim();
  if (!ref || ref.startsWith("/") || ref.includes("..") || ref.includes("\0")) return null;
  for (const base of [gitDir, commonDir]) {
    const loose = readText(join(base, ref), 4096)?.trim();
    if (loose && SHA_RE.test(loose)) return loose.toLowerCase();
  }
  for (const line of readText(join(commonDir, "packed-refs"), MAX_CTRL)?.split(/\r?\n/) ?? []) {
    const sp = line.indexOf(" ");
    if (
      sp > 0 &&
      !line.startsWith("#") &&
      !line.startsWith("^") &&
      line.slice(sp + 1).trim() === ref
    ) {
      const sha = line.slice(0, sp).trim();
      if (SHA_RE.test(sha)) return sha.toLowerCase();
    }
  }
  return null;
}

const fpEntry = (full: string, sym?: { hit: boolean }, max = MAX_CTRL) => {
  const h = createHash("sha256");
  hashEntry(h, "E", full, sym, max);
  return h.digest("hex");
};

function scanProtected(
  root: string,
  rel: string,
  out: Map<string, string>,
  sym: { hit: boolean },
  d = 0,
): void {
  const st = lstat(root);
  if (!st) return;
  if (st.isSymbolicLink() || st.isFile()) {
    if (st.isSymbolicLink()) sym.hit = true;
    return void out.set(rel, fpEntry(root, sym));
  }
  if (!st.isDirectory() || d >= 8) return;
  out.set(`${rel}/`, "DIR");
  try {
    for (const n of fs.readdirSync(root).sort())
      scanProtected(join(root, n), `${rel}/${n}`, out, sym, d + 1);
  } catch {
    out.set(`${rel}/`, "UNREADABLE");
  }
}

function hasAncestorSym(cwd: string, rel: string): boolean {
  let cur = cwd;
  for (const p of rel.split("/").filter(Boolean)) {
    cur = join(cur, p);
    const st = lstat(cur);
    if (!st) return false;
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

function inspectProtected(cwd: string, tracked: readonly string[]) {
  const sym = { hit: false };
  const entries = new Map<string, string>();
  try {
    for (const name of fs.readdirSync(cwd).sort()) {
      const low = name.toLowerCase();
      const full = join(cwd, name);
      if (low === ".github") {
        const st = lstat(full);
        if (st?.isSymbolicLink()) {
          sym.hit = true;
          entries.set(name, fpEntry(full, sym));
        } else if (st?.isDirectory()) {
          for (const sub of fs.readdirSync(full).sort()) {
            if (GH_CHILDREN.has(sub.toLowerCase()))
              scanProtected(join(full, sub), `${name}/${sub}`, entries, sym);
          }
        }
      } else if (TOP_NAMES.has(low)) scanProtected(full, name, entries, sym);
    }
  } catch {
    entries.set(".", "UNREADABLE");
  }
  for (const rel of tracked) {
    if (hasAncestorSym(cwd, rel)) sym.hit = true;
    entries.set(`TRACKED:${rel}`, fpEntry(join(cwd, rel), sym));
  }
  const h = createHash("sha256");
  for (const k of [...entries.keys()].sort()) h.update(`${k}\0${entries.get(k) ?? ""}\0`);
  return { digest: h.digest("hex"), entries, sym: sym.hit };
}

function parseRawDiff(out: string): Map<string, DiffEntry> {
  const res = new Map<string, DiffEntry>();
  const tok = out ? out.split("\0") : [];
  for (let i = 0; i < tok.length;) {
    const hdr = tok[i++] ?? "";
    if (!hdr.startsWith(":")) continue;
    const p = hdr.slice(1).split(" ");
    const st = p[4] ?? "";
    const first = tok[i++] ?? "";
    const target = st.startsWith("R") || st.startsWith("C") ? (tok[i++] ?? "") : first;
    if (target) res.set(target, { newMode: p[1] ?? "", newSha: p[3] ?? "", status: st });
  }
  return res;
}

const nulList = (out: string) => (out ? out.split("\0").filter(Boolean) : []);

async function captureWt(cwd: string, git: GitRunner, dl?: number) {
  const wt = parseRawDiff(await git(["diff", ...RAW_DIFF, "HEAD", "--"], dl));
  const idx = parseRawDiff(await git(["diff", "--cached", ...RAW_DIFF, "--"], dl));
  const untracked = nulList(await git(["ls-files", "--others", "--exclude-standard", "-z"], dl));
  const wtFp = new Map<string, string>();
  const idxFp = new Map<string, string>();
  const h = createHash("sha256");
  for (const p of [...wt.keys()].sort()) {
    const fp = fpEntry(join(cwd, p), undefined, MAX_WT);
    wtFp.set(p, fp);
    const e = wt.get(p);
    h.update(`WT:${p}\0${e?.status ?? ""}\0${e?.newMode ?? ""}\0${fp}\0`);
  }
  for (const p of [...idx.keys()].sort()) {
    const e = idx.get(p);
    const fp = `${e?.status ?? ""}\0${e?.newSha ?? ""}`;
    idxFp.set(p, fp);
    h.update(`IDX:${p}\0${fp}\0`);
  }
  for (const p of [...untracked].sort()) h.update(`U:${p}\0`);
  return { wt, wtFp, idx, idxFp, untracked, hash: h.digest("hex") };
}

function allowedMatcher(cwd: string, paths: readonly string[]): (p: string) => boolean {
  const prefixes: string[] = [];
  const globs: RegExp[] = [];
  let all = false;
  const realRoot = canon(cwd);
  for (const raw of paths) {
    let norm = raw.trim().replaceAll("\\", "/");
    if (!norm) continue;
    if (isAbsolute(norm)) {
      const rel = relative(realRoot, resolve(norm)).replaceAll(sep, "/");
      if (rel.startsWith("..") || isAbsolute(rel)) continue;
      norm = rel;
    }
    norm = norm.replace(/^\.\//, "").replace(/\/+$/, "");
    if (norm === ".") all = true;
    else if (!norm || norm.split("/").includes("..")) continue;
    else if (/[*?]/.test(norm)) {
      const rx = norm
        .replace(/\*+/g, (m) => (m.length >= 2 ? "**" : "*"))
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*\*\//g, "\0D")
        .replace(/\*\*/g, "\0A")
        .replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]")
        .replaceAll("\0D", "(?:.*/)?")
        .replaceAll("\0A", ".*");
      globs.push(new RegExp(`^${rx}$`));
    } else prefixes.push(norm);
  }
  return (p: string) => {
    if (all) return true;
    const c = p.replaceAll("\\", "/").replace(/^\.\//, "");
    return (
      prefixes.some((pre) => c === pre || c.startsWith(`${pre}/`)) || globs.some((r) => r.test(c))
    );
  };
}

export function filterDisableFlags(cfg: string): string[] {
  const names = new Set(["lfs"]);
  for (const e of cfg.split("\0")) {
    const m = /^filter\.(.+)\.(?:clean|smudge|process)$/i.exec(e.split("\n", 1)[0] ?? "");
    if (m?.[1]) names.add(m[1]);
  }
  return [...names].flatMap((n) => [
    "-c",
    `filter.${n}.clean=`,
    "-c",
    `filter.${n}.smudge=`,
    "-c",
    `filter.${n}.process=`,
    // Git treats an empty command as a failure when the driver is required, as Git LFS is.
    "-c",
    `filter.${n}.required=false`,
  ]);
}

const refuse = (reason: string, failureCode: DriverFailureCode): Refusal => ({
  reason,
  failureCode,
});
const gitProt = (git: GitRunner, args: string[], dl?: number) =>
  git([...args, "--", ...ALL_SPECS], dl);

async function runVerifiedSession(
  context: FixContext,
  label: string,
  timeoutMs: number,
  allowedPaths: readonly string[] | undefined,
  signal: AbortSignal | undefined,
  execute: (
    cwd: string,
    remMs: () => number,
    sig?: AbortSignal,
  ) => Promise<{
    refusal: Refusal | null;
    reason: string;
    driverLog: string;
    costUsd?: number;
  }>,
): Promise<DriverResult> {
  const t0 = performance.now();
  const elapsed = () => Math.max(0, Math.round(performance.now() - t0));
  const fail = (
    reason: string,
    code: DriverFailureCode,
    log = "",
    cost?: number,
  ): DriverResult => ({
    applied: false,
    reason,
    driverLog: log,
    durationMs: elapsed(),
    failureCode: code,
    ...(cost !== undefined ? { costUsd: cost } : {}),
  });
  if (signal?.aborted) return fail(`${label} aborted before start`, "aborted");

  const deadline = t0 + timeoutMs;
  const gitEnv = editEnvironment();
  const cwd = context.repoRoot;
  let fltFlags = filterDisableFlags("");
  const rem = (dl = deadline) => {
    const ms = dl - performance.now();
    if (ms <= 0) throw new Error(`${label} timeout after ${Math.round(timeoutMs / 1000)}s`);
    return ms;
  };
  const git: GitRunner = async (args, dl = deadline, allow1 = false) => {
    const r = await runProcess("git", [...BASE_GIT, ...fltFlags, ...args], {
      env: gitEnv,
      cwd,
      signal,
      timeoutMs: rem(dl),
    });
    if (r.exitCode !== 0 && !(allow1 && r.exitCode === 1))
      throw new Error(`Cannot verify Git worktree (${args[0]}, exit ${r.exitCode})`);
    return r.stdout;
  };

  try {
    const gitDir = resolve(cwd, (await git(["rev-parse", "--git-dir"])).trim());
    const commonDir = resolve(cwd, (await git(["rev-parse", "--git-common-dir"])).trim());
    const gitDirs = [gitDir, commonDir];
    fltFlags = filterDisableFlags(
      await git(
        ["config", "--null", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"],
        undefined,
        true,
      ),
    );
    const bCtrl = inspectControlState(cwd, gitDirs);
    const trackedProt = nulList(await gitProt(git, ["ls-files", "-z"]));
    const bProt = inspectProtected(cwd, trackedProt);
    const bHead = (await git(["rev-parse", "--verify", "HEAD"])).trim();
    const extraTop = await git(["ls-files", "--others", "-z", "--", ...TOP_SPECS]);
    const extraAll = new Set(nulList(await gitProt(git, ["ls-files", "--others", "-z"])));
    const pIdxFlags = await gitProt(git, ["ls-files", "-v", "-z"]);
    const pDiffHead = await gitProt(git, ["diff", ...RAW_DIFF, "HEAD"]);
    const pDiffCached = await gitProt(git, ["diff", "--cached", ...RAW_DIFF]);
    const bWt = await captureWt(cwd, git);
    const bUntracked = new Set(bWt.untracked);

    if (bCtrl.sym)
      return fail("Git control path symlink rejected before fix", "control_state_changed");
    if (bProt.sym) return fail("Protected path symlink rejected before fix", "symlink_violation");
    if (extraTop)
      return fail("Untracked CI configuration requires manual review", "protected_edit");

    const run = await execute(cwd, () => rem(), signal);
    const deny = (msg: string, code: DriverFailureCode) =>
      fail(msg, code, run.driverLog, run.costUsd);
    if (run.refusal) return deny(run.refusal.reason, run.refusal.failureCode);

    // Pure-FS pre-git check (R2 Option A)
    const aCtrl = inspectControlState(cwd, gitDirs);
    if (aCtrl.sym)
      return deny(
        "Git control files changed during fix (symlink rejected)",
        "control_state_changed",
      );
    if (bCtrl.exec !== aCtrl.exec)
      return deny("Git control files changed during fix", "control_state_changed");
    const aProt = inspectProtected(cwd, trackedProt);
    if (aProt.sym) return deny("Protected path symlink rejected", "symlink_violation");
    if (bProt.digest !== aProt.digest) {
      const isNew = [...aProt.entries.keys()].some(
        (k) => !k.startsWith("TRACKED:") && !bProt.entries.has(k),
      );
      return deny(
        isNew
          ? "Untracked CI configuration requires manual review"
          : "CI configuration changed during fix",
        "protected_edit",
      );
    }
    if (bCtrl.rep !== aCtrl.rep)
      return deny("Git replace refs changed during fix", "protected_edit");
    const aHeadFs = resolveHeadFs(gitDir, commonDir);
    if (aHeadFs !== null && aHeadFs !== bHead.toLowerCase())
      return deny("HEAD changed during fix", "control_state_changed");
    if (bCtrl.head !== aCtrl.head)
      return deny("Git control files changed during fix", "control_state_changed");

    const dl = Math.max(deadline, performance.now() + GRACE_MS);
    if (bHead !== (await git(["rev-parse", "--verify", "HEAD"], dl)).trim())
      return deny("HEAD changed during fix", "control_state_changed");
    if (pDiffCached !== (await gitProt(git, ["diff", "--cached", ...RAW_DIFF], dl)))
      return deny("CI configuration changed during fix (staged)", "protected_edit");
    if (pIdxFlags !== (await gitProt(git, ["ls-files", "-v", "-z"], dl)))
      return deny("CI configuration index flags changed during fix", "protected_edit");
    if (bCtrl.idx !== aCtrl.idx)
      return deny("Git control files changed during fix", "control_state_changed");
    if (pDiffHead !== (await gitProt(git, ["diff", ...RAW_DIFF, "HEAD"], dl)))
      return deny("CI configuration changed during fix", "protected_edit");
    if (
      nulList(await gitProt(git, ["ls-files", "--others", "-z"], dl)).some((p) => !extraAll.has(p))
    ) {
      return deny("Untracked CI configuration requires manual review", "protected_edit");
    }

    const aWt = await captureWt(cwd, git, dl);
    const touched = new Set<string>();
    for (const [k, v] of aWt.wtFp) if (bWt.wtFp.get(k) !== v) touched.add(k);
    for (const k of bWt.wtFp.keys()) if (!aWt.wtFp.has(k)) touched.add(k);
    for (const [k, v] of aWt.idxFp) if (bWt.idxFp.get(k) !== v) touched.add(k);
    for (const k of bWt.idxFp.keys()) if (!aWt.idxFp.has(k)) touched.add(k);
    for (const p of aWt.untracked) if (!bUntracked.has(p)) touched.add(p);
    const touchedList = [...touched].sort();

    const realRoot = canon(cwd);
    for (const rel of new Set([
      ...touchedList,
      ...aWt.wt.keys(),
      ...aWt.idx.keys(),
      ...aWt.untracked,
    ])) {
      let escaped =
        aWt.wt.get(rel)?.newMode === "120000" ||
        aWt.idx.get(rel)?.newMode === "120000" ||
        hasAncestorSym(cwd, rel);
      if (!escaped) {
        const full = join(cwd, rel);
        try {
          escaped =
            fs.lstatSync(full).isSymbolicLink() ||
            !isPathInsideRoot(realRoot, fs.realpathSync(full));
        } catch (err) {
          escaped =
            (err as NodeJS.ErrnoException).code === "ENOENT"
              ? !isPathInsideRoot(realRoot, resolveRealPathLexical(cwd, rel))
              : true;
        }
      }
      if (escaped) return deny(`Symlink or path escape rejected: ${rel}`, "symlink_violation");
    }
    if (allowedPaths !== undefined) {
      const ok = allowedMatcher(cwd, allowedPaths);
      const outside = touchedList.find((p) => !ok(p));
      if (outside !== undefined)
        return deny(`Modified path outside allowedPaths: ${outside}`, "outside_allowed_paths");
    }
    if (bWt.hash === aWt.hash) return deny("No verifiable worktree edits", "no_changes");
    return {
      applied: true,
      reason: redact(run.reason),
      driverLog: run.driverLog,
      durationMs: elapsed(),
      failureCode: "ok",
      ...(run.costUsd !== undefined ? { costUsd: run.costUsd } : {}),
    };
  } catch (error) {
    if (signal?.aborted) return fail(`${label} aborted`, "aborted");
    const msg = redact(String(error));
    return fail(msg, /timeout/i.test(msg) ? "timeout" : "spawn_error");
  }
}

export async function verifyPostFixChanges(
  context: FixContext,
  allowedPaths: readonly string[] | undefined,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  runAgent: (
    workDir: string,
    runSignal?: AbortSignal,
  ) => Promise<{ exitCode: number; timedOut: boolean; cancelled: boolean; error: string | null }>,
  alreadyIsolated = false,
): Promise<DriverResult> {
  const runVerified = (workDir: string) =>
    runVerifiedSession(
      { ...context, repoRoot: workDir },
      "ACP agent",
      timeoutMs,
      allowedPaths,
      signal,
      async (cwd) => {
        const res = await runAgent(cwd, signal);
        if (res.cancelled)
          return { refusal: refuse("ACP aborted", "aborted"), reason: "", driverLog: "" };
        if (res.timedOut)
          return { refusal: refuse("ACP timed out", "timeout"), reason: "", driverLog: "" };
        if (res.exitCode !== 0 || res.error) {
          return {
            refusal: refuse(
              res.error || `ACP exited ${res.exitCode}`,
              res.error ? "stream_error" : "nonzero_exit",
            ),
            reason: "",
            driverLog: res.error ?? "",
          };
        }
        return { refusal: null, reason: "ACP session completed", driverLog: "" };
      },
    );
  return alreadyIsolated
    ? runVerified(context.repoRoot)
    : runInIsolatedWorktree(context, timeoutMs, signal, runVerified);
}

export async function invokeFixer(
  context: FixContext,
  options: DriverInvocation,
): Promise<DriverResult> {
  const { binary, timeoutSeconds, signal } = options;
  if (signal?.aborted) {
    return {
      applied: false,
      reason: `${binary} aborted before start`,
      driverLog: "",
      failureCode: "aborted",
      durationMs: 0,
    };
  }
  if (!which(binary, context.repoRoot)) {
    return {
      applied: false,
      reason: `${binary} CLI not found in PATH`,
      driverLog: "",
      failureCode: "unavailable",
      durationMs: 0,
    };
  }
  const agentEnv = editEnvironment(options.extraEnv, options.allowEnv);
  return runVerifiedSession(
    context,
    `${binary} CLI`,
    timeoutSeconds * 1000,
    options.allowedPaths,
    signal,
    async (cwd, remMs) => {
      const res = await runProcess(binary, options.args, {
        cwd,
        env: agentEnv,
        stdin: options.stdin,
        signal,
        timeoutMs: remMs(),
        onStdout: options.onStdout,
      });
      const driverLog = redact(res.stdout + res.stderr).slice(-2000);
      if (res.cancelled || res.timedOut || res.exitCode !== 0) {
        options.onFlush?.();
        const refusal = res.cancelled
          ? refuse(`${binary} aborted`, "aborted")
          : res.timedOut
            ? refuse(`${binary} CLI timeout after ${timeoutSeconds}s`, "timeout")
            : refuse(`${binary} exited ${res.exitCode}`, "nonzero_exit");
        return { refusal, reason: "", driverLog };
      }
      let reason = `${binary} CLI completed`;
      let streamErr: string | null = null;
      try {
        const finished = options.finish?.();
        if (finished) reason = finished;
      } catch (err) {
        streamErr = redact(err instanceof Error ? err.message : String(err));
      }
      const err = streamErr ?? options.getStreamError?.();
      const costUsd = options.getCostUsd?.();
      return err
        ? { refusal: refuse(redact(err), "stream_error"), reason, driverLog, costUsd }
        : { refusal: null, reason, driverLog, costUsd };
    },
  );
}
