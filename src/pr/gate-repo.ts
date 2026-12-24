// SPDX-License-Identifier: MIT
// Native TypeScript git repository inspection for Autonomous PR gates:
// health, setup, policyChain, landedChanges, and outcomes ledger parsing.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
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

function runGitSync(repo: string, args: string[]) {
  const done = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    timeout: GIT_TIMEOUT_SECONDS * 1000,
    maxBuffer: 16 * 1024 * 1024,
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

function gitOrThrow(repo: string, ...args: string[]): string {
  const done = runGitSync(repo, args);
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

function gitLog(
  repo: string,
  ...args: string[]
): Array<{ sha: string; parents: string[]; subject: string; body: string }> {
  const out = gitOrThrow(repo, "log", "--format=%H%x1f%P%x1f%s%x1f%b%x1e", ...args);
  const rows: Array<{ sha: string; parents: string[]; subject: string; body: string }> = [];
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
  const rows: Array<{ sha: string; subject: string; revert: boolean }> = [];
  for (const { sha, parents, subject, body } of gitLog(
    repo,
    "--first-parent",
    ...windowArgs,
    branch,
    "--",
  )) {
    let revert = isRevert(subject, body);
    if (!revert && parents.length > 1) {
      const broughtIn = gitLog(repo, `${parents[0]}..${sha}`, "--");
      revert = broughtIn.some((c) => isRevert(c.subject, c.body));
    }
    rows.push({ sha, subject, revert });
  }
  return rows;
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
    } catch (exc) {
      problems.push(
        `${label}:${number}: not JSON (${exc instanceof Error ? exc.message : String(exc)})`,
      );
      continue;
    }
    if (!isPlainObject(parsed) || typeof parsed.id !== "string") {
      problems.push(`${label}:${number}: needs a string id`);
      continue;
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
    rows.push(parsed as OutcomeRow);
  }
  if (problems.length) throw new InputError(problems);
  return rows;
}

export function readOutcomes(path?: string | null): OutcomeRow[] {
  if (!path || !existsSync(path)) return [];
  return parseOutcomes(readFileSync(path, "utf8").split(/\r?\n/), path);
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

export function health(opts: HealthOptions) {
  const branch = opts.ref || opts.branch;
  const minMerges = opts.minMerges ?? 1;
  const changes = landedChanges(opts.repo, branch, opts.since, opts.until);
  const reverts = changes.filter((c) => c.revert).map((c) => c.sha);
  const merged = changes.length;
  const per1000 = merged ? Math.round((reverts.length * 10000) / merged) / 10 : null;
  let rows: OutcomeRow[];
  let ledgerFound: string | null;
  if (opts.ref) {
    const ledgerText = opts.outcomes ? showAtRef(opts.repo, opts.ref, opts.outcomes) : null;
    rows =
      ledgerText !== null
        ? parseOutcomes(ledgerText.split(/\r?\n/), `${opts.ref}:${opts.outcomes}`)
        : [];
    ledgerFound = ledgerText !== null ? `${opts.ref}:${opts.outcomes}` : null;
  } else {
    rows = readOutcomes(opts.outcomes);
    ledgerFound = opts.outcomes && existsSync(opts.outcomes) ? opts.outcomes : null;
  }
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

function policyFilesAt(root: string, ref: string): Set<string> {
  if (ref.startsWith("-")) {
    throw new InputError([`ref: ${JSON.stringify(ref)} is not a revision`]);
  }
  const out = gitOrThrow(root, "ls-tree", "-r", "--name-only", "-z", ref, "--");
  const files = new Set<string>();
  for (const name of out.split("\0")) {
    if (name && basename(name) === POLICY_FILE) files.add(name);
  }
  return files;
}

function resolveStartDir(root: string, raw: string, atRef: Set<string> | null): string {
  if (atRef === null) {
    const target = resolve(root, raw);
    const full = existsSync(target) ? realpathSync(target) : target;
    const rel = relative(root, full);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
      throw new InputError([`${raw}: outside ${root}`]);
    }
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

export function policyChain(rootDir: string, paths: string[], ref: string | null = null) {
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
    throw new InputError([`root: ${rootDir} is not a directory`]);
  }
  const root = realpathSync(rootDir);
  const atRef = ref ? policyFilesAt(root, ref) : null;
  const chains: Record<string, string[]> = {};
  for (const raw of paths) {
    if (raw.startsWith('"')) {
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

function sectionLines(policy: string, section: string): string[] {
  let inside = false;
  const lines: string[] = [];
  for (const line of policy.split(/\r?\n/)) {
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
      .replace(/^\||\|$/g, "")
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

export function setup(repo: string, ref = "origin/main", since = "30 days ago") {
  if (ref.startsWith("-")) {
    throw new InputError([`ref: ${JSON.stringify(ref)} is not a revision`]);
  }
  const changes = landedChanges(repo, ref, since);
  const policy = showAtRef(repo, ref, POLICY_FILE);
  const checks: Array<{ name: string; ok: boolean; detail: string; fix: string }> = [];
  const check = (name: string, ok: boolean, detail: string, fix: string) => {
    checks.push({ name, ok, detail, fix: ok ? "" : fix });
  };
  check(
    "policy",
    policy !== null,
    policy !== null ? `${POLICY_FILE} is on ${ref}` : `no ${POLICY_FILE} at the root of ${ref}`,
    "run policy mode and land the file with the owner seat",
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
  const ledgerRaw = listValue(text, "outcomes", "ledger");
  const ledger =
    ledgerRaw && isNamed(ledgerRaw) ? ledgerRaw.replace(/^`+|`+$/g, "") : DEFAULT_LEDGER;
  const ledgerText = showAtRef(repo, ref, ledger);
  const rows =
    ledgerText !== null ? parseOutcomes(ledgerText.split(/\r?\n/), `${ref}:${ledger}`) : [];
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
