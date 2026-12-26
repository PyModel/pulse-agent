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
const GIT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const LINE_SPLIT_RE = /\r\n|\r|\n/;
const FLOAT64_BUF = new ArrayBuffer(8);
const FLOAT64_VIEW = new DataView(FLOAT64_BUF);

interface GitLogEntry {
  sha: string;
  parents: string[];
  subject: string;
  body: string;
}

function splitLines(text: string): string[] {
  return text.split(LINE_SPLIT_RE);
}

/**
 * Exact IEEE-754 binary64 round-half-to-even to 1 decimal place, matching Python `round(x, 1)`.
 * Decomposes `value` into its exact dyadic rational `(-1)^s * m * 2^e` using `BigInt`.
 */
export function roundHalfToEven1(value: number): number {
  if (!Number.isFinite(value) || value === 0) return value;
  FLOAT64_VIEW.setFloat64(0, value, false);
  const bits = FLOAT64_VIEW.getBigUint64(0, false);
  const sign = bits >> 63n;
  const expBits = Number((bits >> 52n) & 0x7ffn);
  const fracBits = bits & 0x000f_ffff_ffff_ffffn;
  const mantissa = expBits === 0 ? fracBits : (1n << 52n) | fracBits;
  const exp = expBits === 0 ? -1074 : expBits - 1075;
  if (exp >= 0) return value;
  const num = mantissa * 10n;
  const den = 1n << BigInt(-exp);
  let q = num / den;
  const remTwice = (num % den) << 1n;
  if (remTwice > den || (remTwice === den && (q & 1n) === 1n)) {
    q += 1n;
  }
  return Number(`${sign ? "-" : ""}${q}e-1`);
}

function runGitSync(repo: string, args: string[]) {
  const done = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    timeout: GIT_TIMEOUT_SECONDS * 1000,
    maxBuffer: GIT_MAX_OUTPUT_BYTES,
  });
  if (done.error) {
    const code = (done.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new InputError(["git: not found on PATH"]);
    if (code === "ETIMEDOUT") {
      throw new InputError([
        `git ${args.slice(0, 2).join(" ")} timed out after ${GIT_TIMEOUT_SECONDS} s`,
      ]);
    }
    throw new InputError([`git ${args.slice(0, 2).join(" ")} failed: ${done.error.message}`]);
  }
  return done;
}

async function runGitAsync(repo: string, args: string[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  try {
    const res = await runProcess("git", ["-C", repo, ...args], {
      cwd: process.cwd(),
      timeoutMs: GIT_TIMEOUT_SECONDS * 1000,
      maxOutputBytes: GIT_MAX_OUTPUT_BYTES,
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
    if (err instanceof InputError) throw err;
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new InputError(["git: not found on PATH"]);
    }
    throw new InputError([
      `git ${args.slice(0, 2).join(" ")} failed: ${err instanceof Error ? err.message : String(err)}`,
    ]);
  }
}

function gitOrThrow(repo: string, ...args: string[]): string {
  const done = runGitSync(repo, args);
  if (done.status !== 0) {
    throw new InputError([
      `git ${args.slice(0, 2).join(" ")} failed: ${done.stderr.trim() || done.status}`,
    ]);
  }
  return done.stdout;
}

async function gitOrThrowAsync(
  repo: string,
  args: string[],
  signal?: AbortSignal,
): Promise<string> {
  const done = await runGitAsync(repo, args, signal);
  if (done.status !== 0) {
    throw new InputError([
      `git ${args.slice(0, 2).join(" ")} failed: ${done.stderr.trim() || done.status}`,
    ]);
  }
  return done.stdout;
}

export function isRevert(subject: string, body: string): boolean {
  let depth = 0;
  let rest = subject;
  while (rest.startsWith('Revert "')) {
    depth += 1;
    rest = rest.slice('Revert "'.length);
  }
  if (rest.startsWith('Reapply "')) {
    depth += 2;
  }
  if (depth > 0) return depth % 2 === 1;
  return REVERTS_RE.test(body);
}

function parseGitLog(out: string): GitLogEntry[] {
  const rows: GitLogEntry[] = [];
  for (const raw of out.split("\x1e")) {
    const record = raw.replace(/^\n+|\n+$/g, "");
    if (!record) continue;
    const parts = record.split("\x1f");
    const sha = parts[0] ?? "";
    const parentsRaw = parts[1] ?? "";
    const subject = parts[2] ?? "";
    const body = parts.slice(3).join("\x1f");
    rows.push({
      sha,
      parents: parentsRaw ? parentsRaw.split(" ").filter(Boolean) : [],
      subject,
      body,
    });
  }
  return rows;
}

function gitLog(repo: string, ...args: string[]): GitLogEntry[] {
  return parseGitLog(gitOrThrow(repo, "log", "--format=%H%x1f%P%x1f%s%x1f%b%x1e", ...args));
}

async function gitLogAsync(
  repo: string,
  args: string[],
  signal?: AbortSignal,
): Promise<GitLogEntry[]> {
  return parseGitLog(
    await gitOrThrowAsync(repo, ["log", "--format=%H%x1f%P%x1f%s%x1f%b%x1e", ...args], signal),
  );
}

function collectFirstParentSpine(
  newestMergeSha: string,
  bySha: Map<string, GitLogEntry>,
): { spine: GitLogEntry[]; covered: Set<string> } {
  const spine: GitLogEntry[] = [];
  const covered = new Set<string>();
  let cur: string | undefined = newestMergeSha;
  while (cur && !covered.has(cur)) {
    const entry = bySha.get(cur);
    if (!entry) break;
    covered.add(cur);
    spine.push(entry);
    cur = entry.parents[0];
  }
  return { spine, covered };
}

function markBroughtInReverts(
  startSha: string,
  bySha: Map<string, GitLogEntry>,
  ancestors: Set<string>,
): boolean {
  let hasRevert = false;
  const stack: string[] = [startSha];
  while (stack.length > 0) {
    const sha = stack.pop();
    if (!sha || ancestors.has(sha)) continue;
    const node = bySha.get(sha);
    if (!node) continue;
    ancestors.add(sha);
    if (isRevert(node.subject, node.body)) hasRevert = true;
    for (const parent of node.parents) {
      if (!ancestors.has(parent) && bySha.has(parent)) stack.push(parent);
    }
  }
  return hasRevert;
}

function computeMergeReverts(
  newestMergeSha: string,
  batchEntries: GitLogEntry[],
): { mergeReverts: Set<string>; covered: Set<string> } {
  const bySha = new Map<string, GitLogEntry>();
  for (const entry of batchEntries) bySha.set(entry.sha, entry);
  const { spine, covered } = collectFirstParentSpine(newestMergeSha, bySha);
  const ancestors = new Set<string>();
  const mergeReverts = new Set<string>();
  for (let i = spine.length - 1; i >= 0; i--) {
    const commit = spine[i];
    if (commit && markBroughtInReverts(commit.sha, bySha, ancestors)) {
      mergeReverts.add(commit.sha);
    }
  }
  return { mergeReverts, covered };
}

function buildLandedRows(
  firstParents: GitLogEntry[],
  mergeReverts: Set<string>,
): Array<{ sha: string; subject: string; revert: boolean }> {
  return firstParents.map(({ sha, subject, body }) => ({
    sha,
    subject,
    revert: isRevert(subject, body) || mergeReverts.has(sha),
  }));
}

function pendingMergeCommits(firstParents: GitLogEntry[]): GitLogEntry[] {
  return firstParents.filter((c) => !isRevert(c.subject, c.body) && c.parents.length > 1);
}

export function landedChanges(
  repo: string,
  branch: string,
  since: string,
  until?: string | null,
): Array<{ sha: string; subject: string; revert: boolean }> {
  if (branch.startsWith("-")) {
    throw new InputError([`branch: ${JSON.stringify(branch)} is not a branch name`]);
  }
  gitOrThrow(repo, "rev-parse", "--git-dir");
  if (runGitSync(repo, ["rev-parse", "--verify", "--quiet", `${branch}^{commit}`]).status !== 0) {
    throw new InputError([`branch: ${branch} does not resolve to a commit in ${repo}`]);
  }
  const windowArgs = [`--since=${since}`, ...(until ? [`--until=${until}`] : [])];
  const firstParents = gitLog(repo, "--first-parent", ...windowArgs, branch, "--");
  const merges = pendingMergeCommits(firstParents);
  if (!merges.length) return buildLandedRows(firstParents, new Set());

  const newest = merges[0];
  const oldest = merges[merges.length - 1];
  const rangeStart = oldest?.parents[0];
  if (!newest || !rangeStart) return buildLandedRows(firstParents, new Set());

  const batch = gitLog(repo, `${rangeStart}..${newest.sha}`, "--");
  const { mergeReverts, covered } = computeMergeReverts(newest.sha, batch);
  for (const m of merges) {
    if (covered.has(m.sha) || !m.parents[0]) continue;
    const broughtIn = gitLog(repo, `${m.parents[0]}..${m.sha}`, "--");
    if (broughtIn.some((c) => isRevert(c.subject, c.body))) mergeReverts.add(m.sha);
  }
  return buildLandedRows(firstParents, mergeReverts);
}

export async function landedChangesAsync(
  repo: string,
  branch: string,
  since: string,
  until?: string | null,
  signal?: AbortSignal,
): Promise<Array<{ sha: string; subject: string; revert: boolean }>> {
  if (branch.startsWith("-")) {
    throw new InputError([`branch: ${JSON.stringify(branch)} is not a branch name`]);
  }
  await gitOrThrowAsync(repo, ["rev-parse", "--git-dir"], signal);
  const verify = await runGitAsync(
    repo,
    ["rev-parse", "--verify", "--quiet", `${branch}^{commit}`],
    signal,
  );
  if (verify.status !== 0) {
    throw new InputError([`branch: ${branch} does not resolve to a commit in ${repo}`]);
  }
  const windowArgs = [`--since=${since}`, ...(until ? [`--until=${until}`] : [])];
  const firstParents = await gitLogAsync(
    repo,
    ["--first-parent", ...windowArgs, branch, "--"],
    signal,
  );
  const merges = pendingMergeCommits(firstParents);
  if (!merges.length) return buildLandedRows(firstParents, new Set());

  const newest = merges[0];
  const oldest = merges[merges.length - 1];
  const rangeStart = oldest?.parents[0];
  if (!newest || !rangeStart) return buildLandedRows(firstParents, new Set());

  const batch = await gitLogAsync(repo, [`${rangeStart}..${newest.sha}`, "--"], signal);
  const { mergeReverts, covered } = computeMergeReverts(newest.sha, batch);
  for (const m of merges) {
    if (covered.has(m.sha) || !m.parents[0]) continue;
    const broughtIn = await gitLogAsync(repo, [`${m.parents[0]}..${m.sha}`, "--"], signal);
    if (broughtIn.some((c) => isRevert(c.subject, c.body))) mergeReverts.add(m.sha);
  }
  return buildLandedRows(firstParents, mergeReverts);
}

function validateOutcomeRow(
  parsed: unknown,
  label: string,
  number: number,
  problems: string[],
): OutcomeRow | null {
  if (!isPlainObject(parsed) || typeof parsed.id !== "string") {
    problems.push(`${label}:${number}: needs a string id`);
    return null;
  }
  if (
    typeof parsed.kind !== "string" ||
    !(OUTCOME_KINDS as readonly string[]).includes(parsed.kind)
  ) {
    problems.push(`${label}:${number}: kind must be one of ${OUTCOME_KINDS.join(", ")}`);
  }
  if (
    typeof parsed.status !== "string" ||
    !(OUTCOME_STATUSES as readonly string[]).includes(parsed.status)
  ) {
    problems.push(`${label}:${number}: status must be open or closed`);
  }
  if (!Object.hasOwn(parsed, "class_at_merge")) {
    problems.push(`${label}:${number}: class_at_merge is missing (0, 1, 2 or null)`);
  } else if (
    parsed.class_at_merge !== 0 &&
    parsed.class_at_merge !== 1 &&
    parsed.class_at_merge !== 2 &&
    parsed.class_at_merge !== null
  ) {
    problems.push(`${label}:${number}: class_at_merge must be 0, 1, 2 or null`);
  }
  return parsed as OutcomeRow;
}

export function parseOutcomes(lines: Iterable<string>, label: string): OutcomeRow[] {
  const rows: OutcomeRow[] = [];
  const problems: string[] = [];
  let number = 0;
  for (const line of lines) {
    number += 1;
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Never echo raw file content from V8/JSC SyntaxError.message into errors.
      problems.push(`${label}:${number}: not JSON`);
      continue;
    }
    const row = validateOutcomeRow(parsed, label, number, problems);
    if (row) rows.push(row);
  }
  if (problems.length) throw new InputError(problems);
  return rows;
}

export function readOutcomes(path?: string | null): OutcomeRow[] {
  if (!path || !existsSync(path)) return [];
  let text: string;
  try {
    text = readBoundedFile(path, DEFAULT_MAX_TEXT_BYTES);
  } catch (err) {
    throw new InputError([`${path}: ${err instanceof Error ? err.message : String(err)}`]);
  }
  return parseOutcomes(splitLines(text), path);
}

function isRecorded(sha: string, rows: OutcomeRow[]): boolean {
  return rows.some(
    (row) =>
      typeof row.revert_sha === "string" &&
      row.revert_sha.length >= 7 &&
      sha.startsWith(row.revert_sha),
  );
}

function showAtRef(repo: string, ref: string, path: string): string | null {
  const done = runGitSync(repo, ["show", `${ref}:${path}`]);
  return done.status === 0 ? done.stdout : null;
}

async function showAtRefAsync(
  repo: string,
  ref: string,
  path: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const done = await runGitAsync(repo, ["show", `${ref}:${path}`], signal);
  return done.status === 0 ? done.stdout : null;
}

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

function buildHealthReport(
  opts: HealthOptions,
  branch: string,
  changes: Array<{ sha: string; subject: string; revert: boolean }>,
  rows: OutcomeRow[],
  ledgerFound: string | null,
) {
  const minMerges = opts.minMerges ?? 1;
  const reverts = changes.filter((c) => c.revert).map((c) => c.sha);
  const merged = changes.length;
  const per1000 = merged ? roundHalfToEven1((reverts.length * 1000) / merged) : null;
  const reasons: string[] = [];
  if (opts.outcomes && ledgerFound === null) {
    const label = opts.ref ? `${opts.ref}:${opts.outcomes}` : opts.outcomes;
    reasons.push(`outcomes ledger ${label} not found`);
  }
  const openZero = rows.filter((r) => r.status === "open" && r.class_at_merge === 0);
  for (const row of openZero) {
    reasons.push(`outcome ${row.id} (${row.kind}) from a 0_HUMAN landing is open`);
  }
  const unrecorded = reverts.filter((sha) => !isRecorded(sha, rows));
  for (const sha of unrecorded) {
    reasons.push(`revert ${sha.slice(0, 12)} has no outcome row`);
  }
  let rateBreach: boolean | null = null;
  if (
    opts.maxPer1000 !== undefined &&
    opts.maxPer1000 !== null &&
    merged >= minMerges &&
    per1000 !== null
  ) {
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

function validateRef(ref: string): void {
  if (ref.trim().length === 0 || ref.startsWith("-") || ref.includes("\0")) {
    throw new InputError([`ref: ${JSON.stringify(ref)} is not a revision`]);
  }
}

export function health(opts: HealthOptions) {
  if (opts.ref != null) validateRef(opts.ref);
  const branch = opts.ref ?? opts.branch;
  const changes = landedChanges(opts.repo, branch, opts.since, opts.until);
  let rows: OutcomeRow[];
  let ledgerFound: string | null;
  if (opts.ref != null) {
    const ledgerText = opts.outcomes ? showAtRef(opts.repo, opts.ref, opts.outcomes) : null;
    rows =
      ledgerText !== null
        ? parseOutcomes(splitLines(ledgerText), `${opts.ref}:${opts.outcomes}`)
        : [];
    ledgerFound = ledgerText !== null ? `${opts.ref}:${opts.outcomes}` : null;
  } else {
    rows = readOutcomes(opts.outcomes);
    ledgerFound = opts.outcomes && existsSync(opts.outcomes) ? opts.outcomes : null;
  }
  return buildHealthReport(opts, branch, changes, rows, ledgerFound);
}

export async function healthAsync(opts: HealthOptions, signal?: AbortSignal) {
  if (opts.ref != null) validateRef(opts.ref);
  const branch = opts.ref ?? opts.branch;
  const changes = await landedChangesAsync(opts.repo, branch, opts.since, opts.until, signal);
  let rows: OutcomeRow[];
  let ledgerFound: string | null;
  if (opts.ref != null) {
    const ledgerText = opts.outcomes
      ? await showAtRefAsync(opts.repo, opts.ref, opts.outcomes, signal)
      : null;
    rows =
      ledgerText !== null
        ? parseOutcomes(splitLines(ledgerText), `${opts.ref}:${opts.outcomes}`)
        : [];
    ledgerFound = ledgerText !== null ? `${opts.ref}:${opts.outcomes}` : null;
  } else {
    rows = readOutcomes(opts.outcomes);
    ledgerFound = opts.outcomes && existsSync(opts.outcomes) ? opts.outcomes : null;
  }
  return buildHealthReport(opts, branch, changes, rows, ledgerFound);
}

function collectPolicyFiles(out: string): Set<string> {
  const files = new Set<string>();
  for (const name of out.split("\0")) {
    if (name && basename(name) === POLICY_FILE) files.add(name);
  }
  return files;
}

function policyFilesAt(root: string, ref: string): Set<string> {
  validateRef(ref);
  return collectPolicyFiles(gitOrThrow(root, "ls-tree", "-r", "--name-only", "-z", ref, "--"));
}

async function policyFilesAtAsync(
  root: string,
  ref: string,
  signal?: AbortSignal,
): Promise<Set<string>> {
  validateRef(ref);
  return collectPolicyFiles(
    await gitOrThrowAsync(root, ["ls-tree", "-r", "--name-only", "-z", ref, "--"], signal),
  );
}

function resolveStartDir(root: string, raw: string, atRef: Set<string> | null): string {
  if (atRef === null) {
    let full: string;
    try {
      full = resolveRealPathLexical(root, raw);
    } catch (err) {
      throw new InputError([`${raw}: ${err instanceof Error ? err.message : String(err)}`]);
    }
    if (!isPathInsideRoot(root, full)) {
      throw new InputError([`${raw}: outside ${root}`]);
    }
    const rel = relative(root, full);
    const isDir = existsSync(full) && statSync(full).isDirectory();
    const current = isDir ? rel : dirname(rel);
    return current === "." ? "" : current;
  }
  const rel = normalize(raw);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
    throw new InputError([`${raw}: outside ${root}`]);
  }
  const current = dirname(rel);
  return current === "." ? "" : current;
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
    // Git -z never quotes paths. A leading quote there is part of the filename.
    if (pathFormat === "plain" && raw.startsWith('"')) {
      throw new InputError([
        `${raw}: quoted by git; list paths with "git -c core.quotepath=off diff --no-renames --name-only -z" and pass -z`,
      ]);
    }
    let current = resolveStartDir(root, raw, atRef);
    const chain: string[] = [];
    for (;;) {
      const candidate = current ? join(current, POLICY_FILE) : POLICY_FILE;
      const found =
        atRef !== null
          ? atRef.has(candidate)
          : existsSync(join(root, candidate)) && statSync(join(root, candidate)).isFile();
      if (found) chain.push(candidate);
      const parent = dirname(current);
      if (!current || parent === current) break;
      current = parent === "." ? "" : parent;
    }
    chains[raw] = chain;
  }
  const policyFiles = [...new Set(Object.values(chains).flat())].sort();
  const uncovered = Object.entries(chains)
    .filter(([, chain]) => chain.length === 0)
    .map(([path]) => path)
    .sort();
  return { root, ref, paths: chains, policy_files: policyFiles, uncovered };
}

export function policyChain(rootDir: string, paths: string[], ref: string | null = null) {
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
    throw new InputError([`root: ${rootDir} is not a directory`]);
  }
  const root = realpathSync(rootDir);
  const atRef = ref === null ? null : policyFilesAt(root, ref);
  return evaluatePolicyChains(root, paths, ref, atRef);
}

export async function policyChainAsync(
  rootDir: string,
  paths: string[],
  ref: string | null = null,
  signal?: AbortSignal,
  pathFormat: "plain" | "nul" = "plain",
) {
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
    throw new InputError([`root: ${rootDir} is not a directory`]);
  }
  const root = realpathSync(rootDir);
  const atRef = ref === null ? null : await policyFilesAtAsync(root, ref, signal);
  return evaluatePolicyChains(root, paths, ref, atRef, pathFormat);
}

function sectionLines(policy: string, section: string): string[] {
  let inside = false;
  const lines: string[] = [];
  for (const line of splitLines(policy)) {
    if (line.startsWith("## ")) {
      inside = line.slice(3).trim().toLowerCase() === section;
    } else if (inside) {
      lines.push((line.split("<!--")[0] ?? "").trim());
    }
  }
  return lines;
}

function isNamed(value: string | null): boolean {
  if (value === null) return false;
  const cleaned = value
    .trim()
    .replace(/^`+|`+$/g, "")
    .trim();
  return !PLACEHOLDER_RE.test(cleaned);
}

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
    const name = line.slice(1, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (name === key) return value;
  }
  return null;
}

function buildSetupReport(
  ref: string,
  since: string,
  changes: Array<{ sha: string; subject: string; revert: boolean }>,
  policy: string | null,
  ledger: string,
  ledgerText: string | null,
) {
  const checks: Array<{ name: string; ok: boolean; detail: string; fix: string }> = [];
  const check = (name: string, ok: boolean, detail: string, fix: string) => {
    checks.push({ name, ok, detail, fix: ok ? "" : fix });
  };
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
    const source = tableCell(text, "signals", signal);
    check(
      signal,
      isNamed(source),
      isNamed(source)
        ? `${signal} source: ${source}`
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
      : `${unrecorded.length} revert(s) since ${since} with no outcome row: ${unrecorded.map((sha) => sha.slice(0, 12)).join(", ")}`,
    "add one outcome row per revert, citing it in revert_sha",
  );
  const missing = checks.filter((c) => !c.ok).map((c) => c.name);
  return { ref, since, ready: missing.length === 0, missing, checks };
}

function resolveLedgerPath(policy: string | null): string {
  const ledgerRaw = listValue(policy ?? "", "outcomes", "ledger");
  return ledgerRaw && isNamed(ledgerRaw) ? ledgerRaw.replace(/^`+|`+$/g, "") : DEFAULT_LEDGER;
}

export function setup(repo: string, ref = "origin/main", since = "30 days ago") {
  validateRef(ref);
  const changes = landedChanges(repo, ref, since);
  const policy = showAtRef(repo, ref, POLICY_FILE);
  const ledger = resolveLedgerPath(policy);
  const ledgerText = showAtRef(repo, ref, ledger);
  return buildSetupReport(ref, since, changes, policy, ledger, ledgerText);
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
  const ledgerText = await showAtRefAsync(repo, ref, ledger, signal);
  return buildSetupReport(ref, since, changes, policy, ledger, ledgerText);
}
