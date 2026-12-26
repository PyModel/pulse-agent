// SPDX-License-Identifier: MIT
import { runProcess } from "../core/executor.js";

const SHA_RE = /^[0-9a-f]{40}$/;
const SIGNAL_STATES = ["pass", "fail", "pending", "not_run"] as const;
const BASE_SIGNALS = ["tests", "review", "security", "scope"] as const;
const REVIEW_SIGNALS = ["review", "second_review"] as const;
const NEVER_WAIVED = ["tests", "scope"] as const;
export const REQUIRED_FLOORS = [
  "billing",
  "user_data",
  "auth",
  "credentials",
  "security",
  "compliance",
  "policy",
] as const;
const REQUIRED_CLASSIFIERS = ["risk", "architecture", "decisions"] as const;
const DEFAULT_SHORT_SEAT_SIGNALS = ["second_review"] as const;
export const OUTCOME_KINDS = [
  "incident",
  "user_issue",
  "revert",
  "fix_forward",
  "landing_check_fail",
  "blocked_slice",
] as const;
export const OUTCOME_STATUSES = ["open", "closed"] as const;
export const POLICY_FILE = "POLICY.md";
export const DEFAULT_LEDGER = "policy/outcomes.jsonl";
export const GIT_TIMEOUT_SECONDS = 120;

export class InputError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.join("; "));
    this.name = "InputError";
    this.problems = [...problems];
  }
}

export interface GateVerdict {
  pr: number | string | null | undefined;
  head_sha: string;
  verdict: "0_HUMAN" | "1_HUMAN" | "2_HUMAN";
  class: number;
  humans_required: number;
  humans_available: number;
  seats_short: number;
  humans_counted: string[];
  reapproval_needed: string[];
  signals_required: string[];
  waived: string[];
  follow_up: string[];
  may_land: boolean;
  blocked_by: string[];
  reasons: string[];
  policy_files: string[];
  inline_reads: string[];
}

export interface VerifiedGateVerdict extends GateVerdict {
  verified_pr: true;
  session_approvals: string[];
}

interface PrReviewState {
  author?: { login?: string | null } | null;
  state?: string | null;
  commit?: { oid?: string | null } | null;
}

export interface PrViewState {
  headRefOid?: string | null;
  isDraft?: boolean | null;
  reviews?: PrReviewState[] | null;
}

export interface OutcomeRow {
  id: string;
  kind: (typeof OUTCOME_KINDS)[number];
  status: (typeof OUTCOME_STATUSES)[number];
  class_at_merge: 0 | 1 | 2 | null;
  revert_sha?: string;
  [key: string]: unknown;
}

export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isStrList = (v: unknown, allowEmpty = true): v is string[] =>
  Array.isArray(v) &&
  v.every((x) => typeof x === "string" && x.length > 0) &&
  (allowEmpty || v.length > 0);

const isSha = (v: unknown): v is string => typeof v === "string" && SHA_RE.test(v);
const normHandle = (h: string) => h.replace(/^@+/, "").toLowerCase();

function checkFloors(floors: unknown, out: string[]): void {
  if (!Array.isArray(floors)) return void out.push("floors: must be a list");
  const seen = new Set<string>();
  floors.forEach((f, i) => {
    if (!isPlainObject(f)) return void out.push(`floors[${i}]: must be an object`);
    if (typeof f.kind !== "string" || !f.kind)
      return void out.push(`floors[${i}].kind: must be a non-empty string`);
    if (seen.has(f.kind)) out.push(`floors: kind ${f.kind} answered twice`);
    seen.add(f.kind);
    if (f.class !== 1 && f.class !== 2) out.push(`floors[${f.kind}].class: must be 1 or 2`);
    if (typeof f.hit !== "boolean") out.push(`floors[${f.kind}].hit: must be true or false`);
    if (f.why !== undefined && typeof f.why !== "string")
      out.push(`floors[${f.kind}].why: must be a string`);
  });
  for (const k of REQUIRED_FLOORS)
    if (!seen.has(k)) out.push(`floors: built-in kind ${k} has no answer`);
}

function checkClassifiers(classifiers: unknown, out: string[]): void {
  if (!isPlainObject(classifiers)) return void out.push("classifiers: must be an object");
  for (const name of REQUIRED_CLASSIFIERS) {
    if (!Object.hasOwn(classifiers, name)) out.push(`classifiers: ${name} has no answer`);
  }
  for (const [name, a] of Object.entries(classifiers)) {
    if (!isPlainObject(a) || typeof a.needs_human !== "boolean") {
      out.push(`classifiers[${name}].needs_human: must be true or false`);
      continue;
    }
    const humans = a.humans === undefined ? 1 : a.humans;
    if (humans !== 1 && humans !== 2) out.push(`classifiers[${name}].humans: must be 1 or 2`);
    if (a.why !== undefined && typeof a.why !== "string")
      out.push(`classifiers[${name}].why: must be a string`);
  }
}

function checkSignals(signals: unknown, out: string[]): void {
  if (!isPlainObject(signals)) return void out.push("signals: must be an object");
  for (const [name, s] of Object.entries(signals)) {
    if (!isPlainObject(s)) {
      out.push(`signals[${name}]: must be an object`);
      continue;
    }
    if (typeof s.state !== "string" || !(SIGNAL_STATES as readonly string[]).includes(s.state)) {
      out.push(`signals[${name}].state: must be one of ${SIGNAL_STATES.join(", ")}`);
    }
    if (s.state === "pass" && !isSha(s.sha)) {
      out.push(`signals[${name}].sha: a pass must name the 40-hex SHA it ran on`);
    }
    const mf = s.open_must_fix;
    if (
      mf !== undefined &&
      mf !== null &&
      (typeof mf !== "number" || !Number.isInteger(mf) || mf < 0)
    ) {
      out.push(`signals[${name}].open_must_fix: must be a count`);
    }
  }
}

function checkApprovals(approvals: unknown, out: string[]): void {
  if (!Array.isArray(approvals)) return void out.push("approvals: must be a list");
  approvals.forEach((a, i) => {
    if (!isPlainObject(a)) return void out.push(`approvals[${i}]: must be an object`);
    if (typeof a.human !== "string" || !a.human)
      out.push(`approvals[${i}].human: must be a non-empty string`);
    if (!isSha(a.sha))
      out.push(`approvals[${i}].sha: must be the 40-hex SHA the approval was given on`);
    if (Object.hasOwn(a, "carry") && !isPlainObject(a.carry))
      out.push(`approvals[${i}].carry: must be an object`);
  });
}

function checkBreakGlass(data: Record<string, unknown>, out: string[]): void {
  const glass = data.break_glass;
  if (glass == null) return;
  if (!isPlainObject(glass) || typeof glass.active !== "boolean") {
    return void out.push("break_glass.active: must be true or false");
  }
  if (!glass.active) return;
  const humans = isStrList(data.humans) ? data.humans : [];
  if (typeof glass.declared_by !== "string" || !humans.includes(glass.declared_by)) {
    out.push("break_glass.declared_by: must be a human listed in humans");
  }
  if (!isStrList(glass.waive === undefined ? [] : glass.waive)) {
    out.push("break_glass.waive: must be a list of signal names");
  }
  if (!isStrList(data.waivable_signals === undefined ? [] : data.waivable_signals)) {
    out.push("waivable_signals: must be a list of signal names");
  }
}

export function validate(data: unknown): string[] {
  if (!isPlainObject(data)) return ["input: must be a JSON object"];
  const out: string[] = [];
  if (
    data.pr != null &&
    !(typeof data.pr === "number" && Number.isSafeInteger(data.pr)) &&
    !(typeof data.pr === "string" && data.pr.length > 0)
  ) {
    out.push("pr: must be an integer, a non-empty string, or null");
  }
  if (data.why !== undefined && typeof data.why !== "string") out.push("why: must be a string");
  if (!isSha(data.head_sha)) out.push("head_sha: must be a 40-hex commit SHA");
  for (const f of ["draft", "tripwire"] as const) {
    if (typeof data[f] !== "boolean") out.push(`${f}: must be true or false`);
  }
  if (
    !isStrList(data.humans, false) ||
    new Set(data.humans.map(normHandle)).size !== data.humans.length
  ) {
    out.push("humans: must list at least one distinct human");
  }
  if (!isStrList(data.policy_files)) {
    out.push("policy_files: must be a list of paths (empty when no POLICY.md applies)");
  }
  const extra = data.extra_signals === undefined ? [] : data.extra_signals;
  if (!isStrList(extra)) out.push("extra_signals: must be a list of signal names");
  if (Object.hasOwn(data, "short_seat_signals")) {
    const short = data.short_seat_signals;
    if (!isStrList(short, false)) out.push("short_seat_signals: must name at least one signal");
    else if (isStrList(extra)) {
      const always = [
        ...BASE_SIGNALS,
        ...extra.filter((s) => !(BASE_SIGNALS as readonly string[]).includes(s)),
      ];
      const set = new Set<string>(always);
      if (!short.some((s) => !set.has(s)))
        out.push(`short_seat_signals: must name a signal beyond ${always.join(", ")}`);
    }
  }
  checkFloors(data.floors, out);
  checkClassifiers(data.classifiers, out);
  checkSignals(data.signals, out);
  checkApprovals(data.approvals, out);
  checkBreakGlass(data, out);
  return out;
}

interface ApprovalRecord {
  human: string;
  sha: string;
  via?: string;
  class_at_approval?: unknown;
  carry?: Record<string, unknown>;
}

function approvalHolds(a: ApprovalRecord, head: string, cls: number): boolean {
  if (a.sha === head) return true;
  const c = a.carry ?? {};
  return (
    c.within_comments === true &&
    c.adds_scope === false &&
    c.adds_risk === false &&
    typeof a.class_at_approval === "number" &&
    Number.isInteger(a.class_at_approval) &&
    a.class_at_approval >= cls
  );
}

function changeClass(data: Record<string, unknown>): { cls: number; reasons: string[] } {
  let cls = 0;
  const reasons: string[] = [];
  for (const f of data.floors as Array<{
    kind: string;
    class: number;
    hit: boolean;
    why?: string;
  }>) {
    if (!f.hit) continue;
    cls = Math.max(cls, f.class);
    reasons.push(`floor ${f.kind} asks for ${f.class}${f.why ? `: ${f.why}` : ""}`);
  }
  const classifiers = data.classifiers as Record<
    string,
    { needs_human: boolean; humans?: number; why?: string }
  >;
  for (const name of Object.keys(classifiers).sort()) {
    const a = classifiers[name];
    if (!a?.needs_human) continue;
    const want = a.humans ?? 1;
    cls = Math.max(cls, want);
    reasons.push(`classifier ${name} asks for ${want}${a.why ? `: ${a.why}` : ""}`);
  }
  if (data.tripwire) {
    cls = Math.max(cls, 1);
    reasons.push("tripwire is set: zero-human landing is paused");
  }
  if (!(data.policy_files as string[]).length) {
    cls = Math.max(cls, 1);
    reasons.push("no POLICY.md applies: the owner seat is required");
  }
  const glass = (data.break_glass ?? {}) as { active?: boolean; declared_by?: string };
  if (glass.active) {
    cls = Math.max(cls, 1);
    reasons.push(`break glass declared by ${glass.declared_by}`);
  }
  return { cls, reasons };
}

function signalBlocker(
  name: string,
  s: Record<string, unknown> | undefined,
  head: string,
): string | null {
  if (!s) return `signal ${name}: not_run`;
  if (s.state !== "pass") return `signal ${name}: ${String(s.state)}`;
  if (s.sha !== head) return `signal ${name}: stale, ran on ${String(s.sha).slice(0, 12)}`;
  const mf = s.open_must_fix;
  if ((REVIEW_SIGNALS as readonly string[]).includes(name) && mf == null) {
    return `signal ${name}: open_must_fix count missing`;
  }
  return typeof mf === "number" && mf > 0 ? `signal ${name}: ${mf} must-fix finding(s) open` : null;
}

export function decide(data: unknown): GateVerdict {
  const problems = validate(data);
  if (problems.length) throw new InputError(problems);
  const input = data as Record<string, unknown>;
  const head = input.head_sha as string;
  const { cls, reasons } = changeClass(input);
  const humans = input.humans as string[];
  const required = Math.min(cls, humans.length);
  const short = cls - required;
  const needed: string[] = [...BASE_SIGNALS];
  for (const s of (input.extra_signals as string[] | undefined) ?? []) {
    if (!needed.includes(s)) needed.push(s);
  }
  if (short) {
    const shortSigs = (input.short_seat_signals as string[] | undefined) ?? [
      ...DEFAULT_SHORT_SEAT_SIGNALS,
    ];
    for (const s of shortSigs) if (!needed.includes(s)) needed.push(s);
    reasons.push(
      `${short} seat(s) short of class ${cls}: ${shortSigs.join(", ")} required instead`,
    );
  }

  const blocked: string[] = [];
  const waived: string[] = [];
  const glass = (input.break_glass ?? {}) as {
    active?: boolean;
    declared_by?: string;
    waive?: string[];
  };
  if (glass.active) {
    const waivable = new Set(
      ((input.waivable_signals as string[] | undefined) ?? []).filter(
        (s) => !(NEVER_WAIVED as readonly string[]).includes(s),
      ),
    );
    for (const name of glass.waive ?? []) {
      if (waivable.has(name) && needed.includes(name)) waived.push(name);
      else blocked.push(`break glass cannot waive ${name}`);
    }
  }
  if (input.draft) blocked.push("draft: mark the PR ready first");
  const signals = input.signals as Record<string, Record<string, unknown>>;
  for (const name of needed) {
    if (waived.includes(name)) continue;
    const b = signalBlocker(name, Object.hasOwn(signals, name) ? signals[name] : undefined, head);
    if (b) blocked.push(b);
  }
  const listed = new Set(humans);
  const counted: string[] = [];
  const stale: string[] = [];
  for (const a of input.approvals as ApprovalRecord[]) {
    if (!listed.has(a.human) || counted.includes(a.human)) continue;
    if (approvalHolds(a, head, cls)) {
      counted.push(a.human);
      const idx = stale.indexOf(a.human);
      if (idx !== -1) stale.splice(idx, 1);
    } else if (!stale.includes(a.human)) stale.push(a.human);
  }
  if (counted.length < required)
    blocked.push(`humans: ${counted.length} of ${required} seat(s) filled`);
  if (glass.active && glass.declared_by && !counted.includes(glass.declared_by)) {
    blocked.push(`break glass: ${glass.declared_by} has no approval that holds at this head`);
  }
  const inline = [
    ...Object.entries(signals)
      .filter(([, v]) => v.source === "inline")
      .map(([k]) => `signal ${k}`),
    ...Object.entries(input.classifiers as Record<string, { source?: unknown }>)
      .filter(([, v]) => v.source === "inline")
      .map(([k]) => `classifier ${k}`),
  ].sort();

  return {
    pr: (input.pr === undefined ? null : input.pr) as number | string | null,
    head_sha: head,
    verdict: `${cls}_HUMAN` as "0_HUMAN" | "1_HUMAN" | "2_HUMAN",
    class: cls,
    humans_required: required,
    humans_available: humans.length,
    seats_short: short,
    humans_counted: counted,
    reapproval_needed: counted.length < required ? stale : [],
    signals_required: needed,
    waived,
    follow_up: waived.map((n) => `run ${n} on ${head.slice(0, 12)} after landing`),
    may_land: blocked.length === 0,
    blocked_by: blocked,
    reasons,
    policy_files: input.policy_files as string[],
    inline_reads: inline,
  };
}

export async function fetchPrState(
  repoDir: string,
  number: number,
  signal?: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PrViewState> {
  try {
    const res = await runProcess(
      "gh",
      ["pr", "view", String(number), "--json", "headRefOid,isDraft,reviews"],
      {
        cwd: repoDir,
        env,
        signal,
        timeoutMs: GIT_TIMEOUT_SECONDS * 1000,
      },
    );
    signal?.throwIfAborted();
    if (res.timedOut)
      throw new InputError([`gh pr view ${number} timed out after ${GIT_TIMEOUT_SECONDS} s`]);
    if (res.exitCode !== 0)
      throw new InputError([`gh pr view ${number} failed: ${res.stderr.trim() || res.exitCode}`]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      throw new InputError([`gh pr view ${number}: output is not JSON`]);
    }
    if (!isPlainObject(parsed))
      throw new InputError([`gh pr view ${number}: output must be a JSON object`]);
    return parsed as PrViewState;
  } catch (err) {
    if (err instanceof InputError) throw err;
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT")
      throw new InputError(["gh: not found on PATH"]);
    throw err;
  }
}

export function verifyPr(
  data: Record<string, unknown>,
  verdict: GateVerdict,
  state: PrViewState,
): VerifiedGateVerdict {
  const head = data.head_sha as string;
  const blocked = [...verdict.blocked_by];
  if (!isPlainObject(state)) {
    blocked.push("pr state: invalid GitHub PR payload");
    return {
      ...verdict,
      may_land: false,
      blocked_by: blocked,
      verified_pr: true,
      session_approvals: [],
    };
  }
  if (state.headRefOid !== head) {
    blocked.push(
      `pr head is ${String(state.headRefOid).slice(0, 12)}, the input judged ${head.slice(0, 12)}`,
    );
  }
  if (state.isDraft && !data.draft) blocked.push("draft: GitHub shows the PR as a draft");
  const latest = new Map<string, PrReviewState>();
  if (state.reviews !== undefined && !Array.isArray(state.reviews)) {
    blocked.push("reviews: GitHub returned a non-list review payload");
  } else {
    for (const r of state.reviews ?? []) {
      if (
        isPlainObject(r) &&
        (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED" || r.state === "DISMISSED")
      ) {
        const rawLogin = isPlainObject(r.author) ? r.author.login : undefined;
        const login = typeof rawLogin === "string" ? rawLogin.trim().toLowerCase() : "";
        if (login) latest.set(login, r);
      }
    }
  }
  const approvals = data.approvals as ApprovalRecord[];
  const session: string[] = [];
  for (const who of verdict.humans_counted) {
    const holding = approvals.filter(
      (a) => a.human === who && approvalHolds(a, head, verdict.class),
    );
    if (holding.some((a) => a.via === "session")) {
      session.push(who);
      continue;
    }
    const review = latest.get(normHandle(who));
    const oid =
      isPlainObject(review?.commit) && typeof review.commit.oid === "string"
        ? review.commit.oid
        : "";
    if (review?.state !== "APPROVED" || !oid || !holding.some((a) => a.sha === oid)) {
      blocked.push(
        `approval by ${who}: GitHub shows no approving review at the SHA the input names`,
      );
    }
  }
  return {
    ...verdict,
    may_land: blocked.length === 0,
    blocked_by: blocked,
    verified_pr: true,
    session_approvals: session,
  };
}

export {
  type HealthOptions,
  health,
  healthAsync,
  landedChanges,
  landedChangesAsync,
  policyChain,
  policyChainAsync,
  readOutcomes,
  roundHalfToEven1,
  setup,
  setupAsync,
} from "./gate-repo.js";
