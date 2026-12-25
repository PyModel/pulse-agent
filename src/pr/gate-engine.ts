// SPDX-License-Identifier: MIT
// Native TypeScript port of vendor/autonomous-pr/scripts/gate.py (verdict & PR verification).
// Zero Python runtime dependency; 1:1 behavioral parity verified against test_gate.py.
import { runProcess } from "../core/executor.js";

export const SHA_RE = /^[0-9a-f]{40}$/;
export const SIGNAL_STATES = ["pass", "fail", "pending", "not_run"] as const;
export const BASE_SIGNALS = ["tests", "review", "security", "scope"] as const;
export const REVIEW_SIGNALS = ["review", "second_review"] as const;
export const NEVER_WAIVED = ["tests", "scope"] as const;
export const REQUIRED_FLOORS = [
  "billing",
  "user_data",
  "auth",
  "credentials",
  "security",
  "compliance",
  "policy",
] as const;
export const REQUIRED_CLASSIFIERS = ["risk", "architecture", "decisions"] as const;
export const DEFAULT_SHORT_SEAT_SIGNALS = ["second_review"] as const;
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

export interface PrReviewState {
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

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStrList(value: unknown, allowEmpty = true): value is string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string" && v.length > 0)) {
    return false;
  }
  return allowEmpty || value.length > 0;
}

function normalizeHandle(handle: string): string {
  return handle.replace(/^@+/, "").toLowerCase();
}

function checkFloors(floors: unknown, problems: string[]): void {
  if (!Array.isArray(floors)) {
    problems.push("floors: must be a list");
    return;
  }
  const seen = new Set<string>();
  for (let i = 0; i < floors.length; i++) {
    const floor = floors[i];
    if (!isPlainObject(floor)) {
      problems.push(`floors[${i}]: must be an object`);
      continue;
    }
    const kind = floor.kind;
    if (typeof kind !== "string" || !kind) {
      problems.push(`floors[${i}].kind: must be a non-empty string`);
      continue;
    }
    if (seen.has(kind)) problems.push(`floors: kind ${kind} answered twice`);
    seen.add(kind);
    if (floor.class !== 1 && floor.class !== 2) {
      problems.push(`floors[${kind}].class: must be 1 or 2`);
    }
    if (typeof floor.hit !== "boolean") {
      problems.push(`floors[${kind}].hit: must be true or false`);
    }
    if (floor.why !== undefined && typeof floor.why !== "string") {
      problems.push(`floors[${kind}].why: must be a string`);
    }
  }
  for (const kind of REQUIRED_FLOORS) {
    if (!seen.has(kind)) problems.push(`floors: built-in kind ${kind} has no answer`);
  }
}

function checkClassifiers(classifiers: unknown, problems: string[]): void {
  if (!isPlainObject(classifiers)) {
    problems.push("classifiers: must be an object");
    return;
  }
  for (const name of REQUIRED_CLASSIFIERS) {
    if (!Object.hasOwn(classifiers, name)) {
      problems.push(`classifiers: ${name} has no answer`);
    }
  }
  for (const [name, answer] of Object.entries(classifiers)) {
    if (!isPlainObject(answer) || typeof answer.needs_human !== "boolean") {
      problems.push(`classifiers[${name}].needs_human: must be true or false`);
      continue;
    }
    const humans = answer.humans === undefined ? 1 : answer.humans;
    if (humans !== 1 && humans !== 2) {
      problems.push(`classifiers[${name}].humans: must be 1 or 2`);
    }
    if (answer.why !== undefined && typeof answer.why !== "string") {
      problems.push(`classifiers[${name}].why: must be a string`);
    }
  }
}

function checkSignals(signals: unknown, problems: string[]): void {
  if (!isPlainObject(signals)) {
    problems.push("signals: must be an object");
    return;
  }
  for (const [name, signal] of Object.entries(signals)) {
    if (!isPlainObject(signal)) {
      problems.push(`signals[${name}]: must be an object`);
      continue;
    }
    const state = signal.state;
    if (typeof state !== "string" || !(SIGNAL_STATES as readonly string[]).includes(state)) {
      problems.push(`signals[${name}].state: must be one of ${SIGNAL_STATES.join(", ")}`);
    }
    const sha = signal.sha;
    if (state === "pass" && !(typeof sha === "string" && SHA_RE.test(sha))) {
      problems.push(`signals[${name}].sha: a pass must name the 40-hex SHA it ran on`);
    }
    const mustFix = signal.open_must_fix;
    if (
      mustFix !== undefined &&
      mustFix !== null &&
      (typeof mustFix !== "number" || !Number.isInteger(mustFix) || mustFix < 0)
    ) {
      problems.push(`signals[${name}].open_must_fix: must be a count`);
    }
  }
}

function checkApprovals(approvals: unknown, problems: string[]): void {
  if (!Array.isArray(approvals)) {
    problems.push("approvals: must be a list");
    return;
  }
  for (let i = 0; i < approvals.length; i++) {
    const approval = approvals[i];
    if (!isPlainObject(approval)) {
      problems.push(`approvals[${i}]: must be an object`);
      continue;
    }
    if (typeof approval.human !== "string" || !approval.human) {
      problems.push(`approvals[${i}].human: must be a non-empty string`);
    }
    const sha = approval.sha;
    if (!(typeof sha === "string" && SHA_RE.test(sha))) {
      problems.push(`approvals[${i}].sha: must be the 40-hex SHA the approval was given on`);
    }
    if (Object.hasOwn(approval, "carry") && !isPlainObject(approval.carry)) {
      problems.push(`approvals[${i}].carry: must be an object`);
    }
  }
}

function checkBreakGlass(data: Record<string, unknown>, problems: string[]): void {
  const glass = data.break_glass;
  if (glass === undefined || glass === null) return;
  if (!isPlainObject(glass) || typeof glass.active !== "boolean") {
    problems.push("break_glass.active: must be true or false");
    return;
  }
  if (!glass.active) return;
  const humans = isStrList(data.humans) ? data.humans : [];
  if (typeof glass.declared_by !== "string" || !humans.includes(glass.declared_by)) {
    problems.push("break_glass.declared_by: must be a human listed in humans");
  }
  if (!isStrList(glass.waive === undefined ? [] : glass.waive)) {
    problems.push("break_glass.waive: must be a list of signal names");
  }
  if (!isStrList(data.waivable_signals === undefined ? [] : data.waivable_signals)) {
    problems.push("waivable_signals: must be a list of signal names");
  }
}

export function validate(data: unknown): string[] {
  if (!isPlainObject(data)) return ["input: must be a JSON object"];
  const problems: string[] = [];
  if (
    data.pr !== undefined &&
    data.pr !== null &&
    !(typeof data.pr === "number" && Number.isSafeInteger(data.pr)) &&
    !(typeof data.pr === "string" && data.pr.length > 0)
  ) {
    problems.push("pr: must be an integer, a non-empty string, or null");
  }
  if (data.why !== undefined && typeof data.why !== "string") {
    problems.push("why: must be a string");
  }
  const head = data.head_sha;
  if (!(typeof head === "string" && SHA_RE.test(head))) {
    problems.push("head_sha: must be a 40-hex commit SHA");
  }
  for (const flag of ["draft", "tripwire"] as const) {
    if (typeof data[flag] !== "boolean") {
      problems.push(`${flag}: must be true or false`);
    }
  }
  const humans = data.humans;
  if (!isStrList(humans, false) || new Set(humans.map(normalizeHandle)).size !== humans.length) {
    problems.push("humans: must list at least one distinct human");
  }
  if (!isStrList(data.policy_files)) {
    problems.push("policy_files: must be a list of paths (empty when no POLICY.md applies)");
  }
  const rawExtra = data.extra_signals === undefined ? [] : data.extra_signals;
  if (!isStrList(rawExtra)) {
    problems.push("extra_signals: must be a list of signal names");
  }
  if (Object.hasOwn(data, "short_seat_signals")) {
    const shortSignals = data.short_seat_signals;
    if (!isStrList(shortSignals, false)) {
      problems.push("short_seat_signals: must name at least one signal");
    } else if (isStrList(rawExtra)) {
      const extras = rawExtra;
      const always: string[] = [
        ...BASE_SIGNALS,
        ...extras.filter((s) => !(BASE_SIGNALS as readonly string[]).includes(s)),
      ];
      const alwaysSet = new Set(always);
      if (!shortSignals.some((s) => !alwaysSet.has(s))) {
        problems.push(`short_seat_signals: must name a signal beyond ${always.join(", ")}`);
      }
    }
  }
  checkFloors(data.floors, problems);
  checkClassifiers(data.classifiers, problems);
  checkSignals(data.signals, problems);
  checkApprovals(data.approvals, problems);
  checkBreakGlass(data, problems);
  return problems;
}

function changeClass(data: Record<string, unknown>): { cls: number; reasons: string[] } {
  let cls = 0;
  const reasons: string[] = [];
  const floors = data.floors as Array<{
    kind: string;
    class: number;
    hit: boolean;
    why?: string;
  }>;
  for (const floor of floors) {
    if (floor.hit) {
      cls = Math.max(cls, floor.class);
      const why = floor.why ? `: ${floor.why}` : "";
      reasons.push(`floor ${floor.kind} asks for ${floor.class}${why}`);
    }
  }
  const classifiers = data.classifiers as Record<
    string,
    { needs_human: boolean; humans?: number; why?: string }
  >;
  for (const name of Object.keys(classifiers).sort()) {
    const answer = classifiers[name];
    if (answer?.needs_human) {
      const want = answer.humans ?? 1;
      cls = Math.max(cls, want);
      const why = answer.why ? `: ${answer.why}` : "";
      reasons.push(`classifier ${name} asks for ${want}${why}`);
    }
  }
  if (data.tripwire) {
    cls = Math.max(cls, 1);
    reasons.push("tripwire is set: zero-human landing is paused");
  }
  const policyFiles = data.policy_files as string[];
  if (!policyFiles.length) {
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

interface ApprovalRecord {
  human: string;
  sha: string;
  via?: string;
  class_at_approval?: unknown;
  carry?: Record<string, unknown>;
}

function approvalHolds(approval: ApprovalRecord, head: string, cls: number): boolean {
  if (approval.sha === head) return true;
  const carry = approval.carry ?? {};
  const classAt = approval.class_at_approval;
  return (
    carry.within_comments === true &&
    carry.adds_scope === false &&
    carry.adds_risk === false &&
    typeof classAt === "number" &&
    Number.isInteger(classAt) &&
    classAt >= cls
  );
}

function countHumans(
  data: Record<string, unknown>,
  cls: number,
): { counted: string[]; stale: string[] } {
  const head = data.head_sha as string;
  const listed = new Set(data.humans as string[]);
  const counted: string[] = [];
  const stale: string[] = [];
  const approvals = data.approvals as ApprovalRecord[];
  for (const approval of approvals) {
    const who = approval.human;
    if (!listed.has(who) || counted.includes(who)) continue;
    if (approvalHolds(approval, head, cls)) {
      counted.push(who);
      const idx = stale.indexOf(who);
      if (idx !== -1) stale.splice(idx, 1);
    } else if (!stale.includes(who)) {
      stale.push(who);
    }
  }
  return { counted, stale };
}

function signalBlocker(
  name: string,
  signal: Record<string, unknown> | undefined,
  head: string,
): string | null {
  if (!signal) return `signal ${name}: not_run`;
  if (signal.state !== "pass") return `signal ${name}: ${String(signal.state)}`;
  if (signal.sha !== head) {
    return `signal ${name}: stale, ran on ${String(signal.sha).slice(0, 12)}`;
  }
  const mustFix = signal.open_must_fix;
  if (
    (REVIEW_SIGNALS as readonly string[]).includes(name) &&
    (mustFix === undefined || mustFix === null)
  ) {
    return `signal ${name}: open_must_fix count missing`;
  }
  if (typeof mustFix === "number" && mustFix > 0) {
    return `signal ${name}: ${mustFix} must-fix finding(s) open`;
  }
  return null;
}

function inlineReads(data: Record<string, unknown>): string[] {
  const marked: string[] = [];
  const signals = data.signals as Record<string, { source?: unknown }>;
  for (const [name, signal] of Object.entries(signals)) {
    if (signal.source === "inline") marked.push(`signal ${name}`);
  }
  const classifiers = data.classifiers as Record<string, { source?: unknown }>;
  for (const [name, answer] of Object.entries(classifiers)) {
    if (answer.source === "inline") marked.push(`classifier ${name}`);
  }
  return marked.sort();
}

export function decide(data: unknown): GateVerdict {
  const problems = validate(data);
  if (problems.length) throw new InputError(problems);
  const input = data as Record<string, unknown>;
  const head = input.head_sha as string;
  const { cls, reasons } = changeClass(input);
  const humans = input.humans as string[];
  const available = humans.length;
  const required = Math.min(cls, available);
  const short = cls - required;
  const needed: string[] = [...BASE_SIGNALS];
  for (const s of (input.extra_signals as string[] | undefined) ?? []) {
    if (!needed.includes(s)) needed.push(s);
  }
  if (short) {
    const shortSignals = (input.short_seat_signals as string[] | undefined) ?? [
      ...DEFAULT_SHORT_SEAT_SIGNALS,
    ];
    for (const s of shortSignals) {
      if (!needed.includes(s)) needed.push(s);
    }
    reasons.push(
      `${short} seat(s) short of class ${cls}: ${shortSignals.join(", ")} required instead`,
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
    const neverSet = new Set<string>(NEVER_WAIVED);
    const waivable = new Set(
      ((input.waivable_signals as string[] | undefined) ?? []).filter((s) => !neverSet.has(s)),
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
    const signal = Object.hasOwn(signals, name) ? signals[name] : undefined;
    const blocker = signalBlocker(name, signal, head);
    if (blocker) blocked.push(blocker);
  }
  const { counted, stale } = countHumans(input, cls);
  if (counted.length < required) {
    blocked.push(`humans: ${counted.length} of ${required} seat(s) filled`);
  }
  if (glass.active && glass.declared_by && !counted.includes(glass.declared_by)) {
    blocked.push(`break glass: ${glass.declared_by} has no approval that holds at this head`);
  }
  return {
    pr: (input.pr === undefined ? null : input.pr) as number | string | null,
    head_sha: head,
    verdict: `${cls}_HUMAN` as "0_HUMAN" | "1_HUMAN" | "2_HUMAN",
    class: cls,
    humans_required: required,
    humans_available: available,
    seats_short: short,
    humans_counted: counted,
    reapproval_needed: counted.length < required ? stale : [],
    signals_required: needed,
    waived,
    follow_up: waived.map((name) => `run ${name} on ${head.slice(0, 12)} after landing`),
    may_land: blocked.length === 0,
    blocked_by: blocked,
    reasons,
    policy_files: input.policy_files as string[],
    inline_reads: inlineReads(input),
  };
}

export async function fetchPrState(
  repoDir: string,
  number: number,
  signal?: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PrViewState> {
  try {
    const result = await runProcess(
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
    if (result.timedOut) {
      throw new InputError([`gh pr view ${number} timed out after ${GIT_TIMEOUT_SECONDS} s`]);
    }
    if (result.exitCode !== 0) {
      throw new InputError([
        `gh pr view ${number} failed: ${result.stderr.trim() || result.exitCode}`,
      ]);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      throw new InputError([`gh pr view ${number}: output is not JSON`]);
    }
    if (!isPlainObject(parsed)) {
      throw new InputError([`gh pr view ${number}: output must be a JSON object`]);
    }
    return parsed as PrViewState;
  } catch (err) {
    if (err instanceof InputError) throw err;
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new InputError(["gh: not found on PATH"]);
    }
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
  if (state.isDraft && !data.draft) {
    blocked.push("draft: GitHub shows the PR as a draft");
  }
  const latest = new Map<string, PrReviewState>();
  if (state.reviews !== undefined && !Array.isArray(state.reviews)) {
    blocked.push("reviews: GitHub returned a non-list review payload");
  } else {
    for (const review of state.reviews ?? []) {
      if (!isPlainObject(review)) continue;
      if (
        review.state === "APPROVED" ||
        review.state === "CHANGES_REQUESTED" ||
        review.state === "DISMISSED"
      ) {
        const rawLogin = isPlainObject(review.author) ? review.author.login : undefined;
        const login = typeof rawLogin === "string" ? rawLogin.trim().toLowerCase() : "";
        if (login.length > 0) latest.set(login, review);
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
    const handle = normalizeHandle(who);
    const review = handle ? latest.get(handle) : undefined;
    const shas = new Set(holding.map((a) => a.sha));
    const reviewOid =
      isPlainObject(review?.commit) && typeof review.commit.oid === "string"
        ? review.commit.oid
        : "";
    if (review?.state !== "APPROVED" || !reviewOid || !shas.has(reviewOid)) {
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
  isRevert,
  landedChanges,
  landedChangesAsync,
  parseOutcomes,
  policyChain,
  policyChainAsync,
  readOutcomes,
  roundHalfToEven1,
  setup,
  setupAsync,
} from "./gate-repo.js";
