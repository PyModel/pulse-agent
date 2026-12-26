// SPDX-License-Identifier: MIT
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { runProcess } from "../core/executor.js";
import {
  DEFAULT_MAX_TEXT_BYTES,
  isPathInsideRoot,
  readBoundedFile,
  resolveRealPathLexical,
} from "../core/fs-guard.js";
import {
  DEFAULT_LEDGER,
  GIT_TIMEOUT_SECONDS,
  InputError,
  OUTCOME_KINDS,
  OUTCOME_STATUSES,
  type OutcomeRow,
  POLICY_FILE,
  isPlainObject,
} from "./gate-engine.js";

const REVERTS_RE = /This reverts commit [0-9a-f]{7,40}/;
const PLACEHOLDER_RE = /^(<[^>]*>|none|none yet|n\/a|tbd|todo|-)?$/i;
const GIT_MAX_BYTES = 16 * 1024 * 1024;
const LOG_FMT = "--format=%H%x1f%P%x1f%s%x1f%b%x1e";
const F64 = new DataView(new ArrayBuffer(8));

interface GitLogEntry {
  sha: string;
  parents: string[];
  subject: string;
  body: string;
}
interface GitRes {
  status: number | null;
  stdout: string;
  stderr: string;
}
type LandedRow = { sha: string; subject: string; revert: boolean };

const splitLines = (text: string) => text.split(/\r\n|\r|\n/);

/** Exact IEEE-754 binary64 round-half-to-even to 1 decimal place (matches Python `round(x, 1)`). */
export function roundHalfToEven1(value: number): number {
  if (!Number.isFinite(value) || value === 0) return value;
  F64.setFloat64(0, value, false);
  const bits = F64.getBigUint64(0, false);
  const sign = bits >> 63n;
  const expBits = Number((bits >> 52n) & 0x7ffn);
  const fracBits = bits & 0x000f_ffff_ffff_ffffn;
  const mantissa = expBits === 0 ? fracBits : (1n << 52n) | fracBits;
  const exp = expBits === 0 ? -1074 : expBits - 1075;
  if (exp >= 0) return value;
  const num = mantissa * 10n;
  const den = 1n << BigInt(-exp);
  let q = num / den;
  const rem2 = (num % den) << 1n;
  if (rem2 > den || (rem2 === den && (q & 1n) === 1n)) q += 1n;
  return Number(`${sign ? "-" : ""}${q}e-1`);
}

function throwGitErr(args: string[], err: unknown): never {
  if (err instanceof InputError) throw err;
  const code = (err as NodeJS.ErrnoException)?.code;
  const cmd = args.slice(0, 2).join(" ");
  if (code === "ENOENT") throw new InputError(["git: not found on PATH"]);
  if (code === "ETIMEDOUT")
    throw new InputError([`git ${cmd} timed out after ${GIT_TIMEOUT_SECONDS} s`]);
  throw new InputError([`git ${cmd} failed: ${err instanceof Error ? err.message : String(err)}`]);
}

function assertGitOk(args: string[], done: GitRes): string {
  if (done.status !== 0) {
    throw new InputError([
      `git ${args.slice(0, 2).join(" ")} failed: ${done.stderr.trim() || done.status}`,
    ]);
  }
  return done.stdout;
}

function runGitSync(repo: string, args: string[]): GitRes {
  const done = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    timeout: GIT_TIMEOUT_SECONDS * 1000,
    maxBuffer: GIT_MAX_BYTES,
  });
  if (done.error) throwGitErr(args, done.error);
  return done;
}

async function runGitAsync(repo: string, args: string[], signal?: AbortSignal): Promise<GitRes> {
  signal?.throwIfAborted();
  try {
    const res = await runProcess("git", ["-C", repo, ...args], {
      cwd: process.cwd(),
      timeoutMs: GIT_TIMEOUT_SECONDS * 1000,
      maxOutputBytes: GIT_MAX_BYTES,
      signal,
    });
    if (res.cancelled) throw new InputError(["git operation aborted"]);
    if (res.timedOut) {
      throw new InputError([
        `git ${args.slice(0, 2).join(" ")} timed out after ${GIT_TIMEOUT_SECONDS} s`,
      ]);
    }
    return { status: res.exitCode, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    throwGitErr(args, err);
  }
}

const gitOrThrow = (repo: string, ...args: string[]) => assertGitOk(args, runGitSync(repo, args));
const gitOrThrowAsync = async (repo: string, args: string[], signal?: AbortSignal) =>
  assertGitOk(args, await runGitAsync(repo, args, signal));

function isRevert(subject: string, body: string): boolean {
  let depth = 0;
  let rest = subject;
  while (rest.startsWith('Revert "')) {
    depth += 1;
    rest = rest.slice(8);
  }
  if (rest.startsWith('Reapply "')) depth += 2;
  return depth > 0 ? depth % 2 === 1 : REVERTS_RE.test(body);
}

function parseGitLog(out: string): GitLogEntry[] {
  const rows: GitLogEntry[] = [];
  for (const raw of out.split("\x1e")) {
    const rec = raw.replace(/^\n+|\n+$/g, "");
    if (!rec) continue;
    const [sha = "", parents = "", subject = "", ...body] = rec.split("\x1f");
    rows.push({
      sha,
      parents: parents ? parents.split(" ").filter(Boolean) : [],
      subject,
      body: body.join("\x1f"),
    });
  }
  return rows;
}

function computeMergeReverts(newestSha: string, batch: GitLogEntry[]) {
  const bySha = new Map(batch.map((e) => [e.sha, e]));
  const spine: GitLogEntry[] = [];
  const covered = new Set<string>();
  for (let cur: string | undefined = newestSha; cur && !covered.has(cur);) {
    const entry = bySha.get(cur);
    if (!entry) break;
    covered.add(cur);
    spine.push(entry);
    cur = entry.parents[0];
  }
  const ancestors = new Set<string>();
  const mergeReverts = new Set<string>();
  for (let i = spine.length - 1; i >= 0; i--) {
    const commit = spine[i];
    if (!commit) continue;
    let hasRevert = false;
    const stack = [commit.sha];
    while (stack.length > 0) {
      const sha = stack.pop();
      if (!sha || ancestors.has(sha)) continue;
      const node = bySha.get(sha);
      if (!node) continue;
      ancestors.add(sha);
      if (isRevert(node.subject, node.body)) hasRevert = true;
      for (const p of node.parents) if (!ancestors.has(p) && bySha.has(p)) stack.push(p);
    }
    if (hasRevert) mergeReverts.add(commit.sha);
  }
  return { mergeReverts, covered };
}

const buildLandedRows = (first: GitLogEntry[], mergeReverts: Set<string>): LandedRow[] =>
  first.map(({ sha, subject, body }) => ({
    sha,
    subject,
    revert: isRevert(subject, body) || mergeReverts.has(sha),
  }));

function validateBranch(branch: string): void {
  if (branch.startsWith("-"))
    throw new InputError([`branch: ${JSON.stringify(branch)} is not a branch name`]);
}

function validateRef(ref: string): void {
  if (!ref.trim() || ref.startsWith("-") || ref.includes("\0")) {
    throw new InputError([`ref: ${JSON.stringify(ref)} is not a revision`]);
  }
}

function mergeBatchPlan(first: GitLogEntry[]) {
  const merges = first.filter((c) => !isRevert(c.subject, c.body) && c.parents.length > 1);
  const newest = merges[0];
  const rangeStart = merges[merges.length - 1]?.parents[0];
  return newest && rangeStart ? { merges, newest, rangeStart } : null;
}

export function landedChanges(
  repo: string,
  branch: string,
  since: string,
  until?: string | null,
): LandedRow[] {
  validateBranch(branch);
  gitOrThrow(repo, "rev-parse", "--git-dir");
  if (runGitSync(repo, ["rev-parse", "--verify", "--quiet", `${branch}^{commit}`]).status !== 0) {
    throw new InputError([`branch: ${branch} does not resolve to a commit in ${repo}`]);
  }
  const log = (...a: string[]) => parseGitLog(gitOrThrow(repo, "log", LOG_FMT, ...a));
  const first = log(
    "--first-parent",
    `--since=${since}`,
    ...(until ? [`--until=${until}`] : []),
    branch,
    "--",
  );
  const plan = mergeBatchPlan(first);
  if (!plan) return buildLandedRows(first, new Set());
  const { mergeReverts, covered } = computeMergeReverts(
    plan.newest.sha,
    log(`${plan.rangeStart}..${plan.newest.sha}`, "--"),
  );
  for (const m of plan.merges) {
    if (
      !covered.has(m.sha) &&
      m.parents[0] &&
      log(`${m.parents[0]}..${m.sha}`, "--").some((c) => isRevert(c.subject, c.body))
    ) {
      mergeReverts.add(m.sha);
    }
  }
  return buildLandedRows(first, mergeReverts);
}

export async function landedChangesAsync(
  repo: string,
  branch: string,
  since: string,
  until?: string | null,
  signal?: AbortSignal,
): Promise<LandedRow[]> {
  validateBranch(branch);
  await gitOrThrowAsync(repo, ["rev-parse", "--git-dir"], signal);
  if (
    (await runGitAsync(repo, ["rev-parse", "--verify", "--quiet", `${branch}^{commit}`], signal))
      .status !== 0
  ) {
    throw new InputError([`branch: ${branch} does not resolve to a commit in ${repo}`]);
  }
  const log = async (...a: string[]) =>
    parseGitLog(await gitOrThrowAsync(repo, ["log", LOG_FMT, ...a], signal));
  const first = await log(
    "--first-parent",
    `--since=${since}`,
    ...(until ? [`--until=${until}`] : []),
    branch,
    "--",
  );
  const plan = mergeBatchPlan(first);
  if (!plan) return buildLandedRows(first, new Set());
  const { mergeReverts, covered } = computeMergeReverts(
    plan.newest.sha,
    await log(`${plan.rangeStart}..${plan.newest.sha}`, "--"),
  );
  for (const m of plan.merges) {
    if (
      !covered.has(m.sha) &&
      m.parents[0] &&
      (await log(`${m.parents[0]}..${m.sha}`, "--")).some((c) => isRevert(c.subject, c.body))
    ) {
      mergeReverts.add(m.sha);
    }
  }
  return buildLandedRows(first, mergeReverts);
}

function parseOutcomes(lines: Iterable<string>, label: string): OutcomeRow[] {
  const rows: OutcomeRow[] = [];
  const problems: string[] = [];
  let n = 0;
  for (const line of lines) {
    n += 1;
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      problems.push(`${label}:${n}: not JSON`);
      continue;
    }
    if (!isPlainObject(parsed) || typeof parsed.id !== "string") {
      problems.push(`${label}:${n}: needs a string id`);
      continue;
    }
    if (
      typeof parsed.kind !== "string" ||
      !(OUTCOME_KINDS as readonly string[]).includes(parsed.kind)
    ) {
      problems.push(`${label}:${n}: kind must be one of ${OUTCOME_KINDS.join(", ")}`);
    }
    if (
      typeof parsed.status !== "string" ||
      !(OUTCOME_STATUSES as readonly string[]).includes(parsed.status)
    ) {
      problems.push(`${label}:${n}: status must be open or closed`);
    }
    if (!Object.hasOwn(parsed, "class_at_merge")) {
      problems.push(`${label}:${n}: class_at_merge is missing (0, 1, 2 or null)`);
    } else if (![0, 1, 2, null].includes(parsed.class_at_merge as never)) {
      problems.push(`${label}:${n}: class_at_merge must be 0, 1, 2 or null`);
    }
    rows.push(parsed as OutcomeRow);
  }
  if (problems.length) throw new InputError(problems);
  return rows;
}

export function readOutcomes(path?: string | null): OutcomeRow[] {
  if (!path || !existsSync(path)) return [];
  try {
    return parseOutcomes(splitLines(readBoundedFile(path, DEFAULT_MAX_TEXT_BYTES)), path);
  } catch (err) {
    if (err instanceof InputError) throw err;
    throw new InputError([`${path}: ${err instanceof Error ? err.message : String(err)}`]);
  }
}

const isRecorded = (sha: string, rows: OutcomeRow[]) =>
  rows.some(
    (r) =>
      typeof r.revert_sha === "string" && r.revert_sha.length >= 7 && sha.startsWith(r.revert_sha),
  );

const showAtRef = (repo: string, ref: string, path: string): string | null => {
  const d = runGitSync(repo, ["show", `${ref}:${path}`]);
  return d.status === 0 ? d.stdout : null;
};

const showAtRefAsync = async (repo: string, ref: string, path: string, signal?: AbortSignal) => {
  const d = await runGitAsync(repo, ["show", `${ref}:${path}`], signal);
  return d.status === 0 ? d.stdout : null;
};

export interface HealthOptions {
  repo: string;
  branch: string;
  since: string;
  until?: string | null;
  outcomes?: string | null;
  maxPer1000?: number | null;
  minMerges?: number;
  ref?: string | null;
}

function finalizeHealth(
  opts: HealthOptions,
  branch: string,
  changes: LandedRow[],
  refText: string | null,
) {
  let rows: OutcomeRow[];
  let ledgerFound: string | null;
  if (opts.ref != null) {
    rows =
      refText !== null ? parseOutcomes(splitLines(refText), `${opts.ref}:${opts.outcomes}`) : [];
    ledgerFound = refText !== null ? `${opts.ref}:${opts.outcomes}` : null;
  } else {
    rows = readOutcomes(opts.outcomes);
    ledgerFound = opts.outcomes && existsSync(opts.outcomes) ? opts.outcomes : null;
  }
  const minMerges = opts.minMerges ?? 1;
  const reverts = changes.filter((c) => c.revert).map((c) => c.sha);
  const merged = changes.length;
  const per1000 = merged ? roundHalfToEven1((reverts.length * 1000) / merged) : null;
  const reasons: string[] = [];
  if (opts.outcomes && ledgerFound === null) {
    reasons.push(
      `outcomes ledger ${opts.ref ? `${opts.ref}:${opts.outcomes}` : opts.outcomes} not found`,
    );
  }
  const openZero = rows.filter((r) => r.status === "open" && r.class_at_merge === 0);
  for (const r of openZero)
    reasons.push(`outcome ${r.id} (${r.kind}) from a 0_HUMAN landing is open`);
  const unrecorded = reverts.filter((sha) => !isRecorded(sha, rows));
  for (const sha of unrecorded) reasons.push(`revert ${sha.slice(0, 12)} has no outcome row`);
  let rateBreach: boolean | null = null;
  if (opts.maxPer1000 != null && merged >= minMerges && per1000 !== null) {
    rateBreach = per1000 > opts.maxPer1000;
    if (rateBreach) {
      reasons.push(
        `${per1000} reverts per 1,000 over ${merged} landed changes exceeds ${opts.maxPer1000}`,
      );
    }
  }
  return {
    branch,
    since: opts.since,
    until: opts.until ?? null,
    merged,
    reverts: reverts.length,
    per_1000: per1000,
    revert_shas: reverts,
    unrecorded_reverts: unrecorded,
    open_zero_human_outcomes: openZero.map((r) => r.id),
    outcomes_file: ledgerFound,
    rate_breach: rateBreach,
    tripwire: reasons.length > 0,
    reasons,
  };
}

export function health(opts: HealthOptions) {
  if (opts.ref != null) validateRef(opts.ref);
  const branch = opts.ref ?? opts.branch;
  const changes = landedChanges(opts.repo, branch, opts.since, opts.until);
  const refText =
    opts.ref != null && opts.outcomes ? showAtRef(opts.repo, opts.ref, opts.outcomes) : null;
  return finalizeHealth(opts, branch, changes, refText);
}

export async function healthAsync(opts: HealthOptions, signal?: AbortSignal) {
  if (opts.ref != null) validateRef(opts.ref);
  const branch = opts.ref ?? opts.branch;
  const changes = await landedChangesAsync(opts.repo, branch, opts.since, opts.until, signal);
  const refText =
    opts.ref != null && opts.outcomes
      ? await showAtRefAsync(opts.repo, opts.ref, opts.outcomes, signal)
      : null;
  return finalizeHealth(opts, branch, changes, refText);
}

const collectPolicyFiles = (out: string) =>
  new Set(out.split("\0").filter((name) => name && basename(name) === POLICY_FILE));

function resolveStartDir(root: string, raw: string, atRef: Set<string> | null): string {
  if (atRef === null) {
    let full: string;
    try {
      full = resolveRealPathLexical(root, raw);
    } catch (err) {
      throw new InputError([`${raw}: ${err instanceof Error ? err.message : String(err)}`]);
    }
    if (!isPathInsideRoot(root, full)) throw new InputError([`${raw}: outside ${root}`]);
    const rel = relative(root, full);
    const cur = existsSync(full) && statSync(full).isDirectory() ? rel : dirname(rel);
    return cur === "." ? "" : cur;
  }
  const rel = normalize(raw);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
    throw new InputError([`${raw}: outside ${root}`]);
  }
  const cur = dirname(rel);
  return cur === "." ? "" : cur;
}

function evaluatePolicyChains(
  root: string,
  paths: string[],
  ref: string | null,
  atRef: Set<string> | null,
  pathFormat: "plain" | "nul" = "plain",
) {
  const chains: Record<string, string[]> = Object.create(null);
  for (const raw of paths) {
    if (pathFormat === "plain" && raw.startsWith('"')) {
      throw new InputError([
        `${raw}: quoted by git; list paths with "git -c core.quotepath=off diff --no-renames --name-only -z" and pass -z`,
      ]);
    }
    let cur = resolveStartDir(root, raw, atRef);
    const chain: string[] = [];
    for (;;) {
      const cand = cur ? join(cur, POLICY_FILE) : POLICY_FILE;
      const found =
        atRef !== null
          ? atRef.has(cand)
          : existsSync(join(root, cand)) && statSync(join(root, cand)).isFile();
      if (found) chain.push(cand);
      const parent = dirname(cur);
      if (!cur || parent === cur) break;
      cur = parent === "." ? "" : parent;
    }
    chains[raw] = chain;
  }
  return {
    root,
    ref,
    paths: chains,
    policy_files: [...new Set(Object.values(chains).flat())].sort(),
    uncovered: Object.entries(chains)
      .filter(([, c]) => c.length === 0)
      .map(([p]) => p)
      .sort(),
  };
}

function assertRootDir(rootDir: string): string {
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
    throw new InputError([`root: ${rootDir} is not a directory`]);
  }
  return realpathSync(rootDir);
}

export function policyChain(rootDir: string, paths: string[], ref: string | null = null) {
  const root = assertRootDir(rootDir);
  const atRef =
    ref === null
      ? null
      : (validateRef(ref),
        collectPolicyFiles(gitOrThrow(root, "ls-tree", "-r", "--name-only", "-z", ref, "--")));
  return evaluatePolicyChains(root, paths, ref, atRef);
}

export async function policyChainAsync(
  rootDir: string,
  paths: string[],
  ref: string | null = null,
  signal?: AbortSignal,
  pathFormat: "plain" | "nul" = "plain",
) {
  const root = assertRootDir(rootDir);
  const atRef =
    ref === null
      ? null
      : (validateRef(ref),
        collectPolicyFiles(
          await gitOrThrowAsync(root, ["ls-tree", "-r", "--name-only", "-z", ref, "--"], signal),
        ));
  return evaluatePolicyChains(root, paths, ref, atRef, pathFormat);
}

function sectionLines(policy: string, section: string): string[] {
  let inside = false;
  const lines: string[] = [];
  for (const line of splitLines(policy)) {
    if (line.startsWith("## ")) inside = line.slice(3).trim().toLowerCase() === section;
    else if (inside) lines.push((line.split("<!--")[0] ?? "").trim());
  }
  return lines;
}

const isNamed = (v: string | null) =>
  v !== null &&
  !PLACEHOLDER_RE.test(
    v
      .trim()
      .replace(/^`+|`+$/g, "")
      .trim(),
  );

function tableCell(policy: string, section: string, row: string): string | null {
  for (const line of sectionLines(policy, section)) {
    if (!line.startsWith("|")) continue;
    const cells = line
      .replace(/^\|+|\|+$/g, "")
      .split("|")
      .map((c) => c.trim());
    if (cells.length >= 2 && (cells[0] ?? "").replace(/^`+|`+$/g, "").toLowerCase() === row) {
      return cells[1] ?? null;
    }
  }
  return null;
}

function listValue(policy: string, section: string, key: string): string | null {
  for (const line of sectionLines(policy, section)) {
    if (!line.startsWith("-") || !line.includes(":")) continue;
    const idx = line.indexOf(":");
    if (line.slice(1, idx).trim().toLowerCase() === key) return line.slice(idx + 1).trim();
  }
  return null;
}

function resolveLedgerPath(policy: string | null): string {
  const raw = listValue(policy ?? "", "outcomes", "ledger");
  return raw && isNamed(raw) ? raw.replace(/^`+|`+$/g, "") : DEFAULT_LEDGER;
}

function buildSetupReport(
  ref: string,
  since: string,
  changes: LandedRow[],
  policy: string | null,
  ledger: string,
  ledgerText: string | null,
) {
  const checks: Array<{ name: string; ok: boolean; detail: string; fix: string }> = [];
  const check = (name: string, ok: boolean, detail: string, fix: string) =>
    checks.push({ name, ok, detail, fix: ok ? "" : fix });
  check(
    "policy",
    policy !== null,
    policy !== null ? `${POLICY_FILE} is on ${ref}` : `no ${POLICY_FILE} at the root of ${ref}`,
    "add a root POLICY.md with owner approval",
  );
  const text = policy ?? "";
  const owner = listValue(text, "humans", "owner");
  check(
    "humans",
    isNamed(owner),
    isNamed(owner) ? `owner is ${owner}` : "POLICY.md § Humans names no owner",
    "put the owner handle under ## Humans",
  );
  for (const signal of ["tests", "security"] as const) {
    const src = tableCell(text, "signals", signal);
    check(
      signal,
      isNamed(src),
      isNamed(src)
        ? `${signal} source: ${src}`
        : `POLICY.md § Signals names no source for ${signal}`,
      `name the command or scanner for ${signal} under ## Signals; until then it reads not_run`,
    );
  }
  const rows = ledgerText !== null ? parseOutcomes(splitLines(ledgerText), `${ref}:${ledger}`) : [];
  check(
    "ledger",
    ledgerText !== null,
    ledgerText !== null
      ? `${ledger} is on ${ref} with ${rows.length} row(s)`
      : `no ${ledger} on ${ref}`,
    "create the outcomes ledger and land it with the policy",
  );
  const unrecorded = changes.filter((c) => c.revert && !isRecorded(c.sha, rows)).map((c) => c.sha);
  check(
    "reverts",
    unrecorded.length === 0,
    unrecorded.length === 0
      ? `every revert since ${since} has an outcome row`
      : `${unrecorded.length} revert(s) since ${since} with no outcome row: ${unrecorded.map((s) => s.slice(0, 12)).join(", ")}`,
    "add one outcome row per revert, citing it in revert_sha",
  );
  const missing = checks.filter((c) => !c.ok).map((c) => c.name);
  return { ref, since, ready: missing.length === 0, missing, checks };
}

export function setup(repo: string, ref = "origin/main", since = "30 days ago") {
  validateRef(ref);
  const changes = landedChanges(repo, ref, since);
  const policy = showAtRef(repo, ref, POLICY_FILE);
  const ledger = resolveLedgerPath(policy);
  return buildSetupReport(ref, since, changes, policy, ledger, showAtRef(repo, ref, ledger));
}

export async function setupAsync(
  repo: string,
  ref = "origin/main",
  since = "30 days ago",
  signal?: AbortSignal,
) {
  validateRef(ref);
  const changes = await landedChangesAsync(repo, ref, since, null, signal);
  const policy = await showAtRefAsync(repo, ref, POLICY_FILE, signal);
  const ledger = resolveLedgerPath(policy);
  return buildSetupReport(
    ref,
    since,
    changes,
    policy,
    ledger,
    await showAtRefAsync(repo, ref, ledger, signal),
  );
}
