// SPDX-License-Identifier: MIT
import { isDeepStrictEqual } from "node:util";
import { redact } from "../util.js";
import { ObservationChanged, oid, sameTarget } from "./evidence.js";
import { ProviderRetry } from "./provider.js";
import type { Gate, Snapshot, StewardProgressEvent } from "./types.js";

function pause(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, Math.ceil(ms));
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

export interface Operations {
  event?: (ms: number, signal: AbortSignal) => Promise<void>;
  observe: (signal: AbortSignal) => Promise<Snapshot>;
  gate?: (head: string, signal: AbortSignal) => Promise<Gate>;
  repair?: (snapshot: Snapshot, signal: AbortSignal) => Promise<string[]>;
  onEvent?: (event: StewardProgressEvent) => void;
}

export type StewardPorts = Operations;

export interface StewardOptions {
  expectedHead?: string;
  onEvent?: (event: StewardProgressEvent) => void;
}

interface WaitState {
  expectedHead?: string;
  initial?: Snapshot;
  quietUntil?: number;
  throttles: number;
}

function green(snapshot: Snapshot) {
  return snapshot.state === "green" && !snapshot.draft && !snapshot.failedChecks.length;
}

function readyDelay(snapshot: Snapshot): number {
  const delay = snapshot.readyDelayMs ?? 0;
  if (!Number.isFinite(delay) || delay < 0) throw new Error("Invalid ready delay");
  return delay;
}

function stale(initial: Snapshot, snapshot: Snapshot) {
  return { status: "stale", head: initial.head, previousTarget: initial.target, snapshot };
}

function safeEmit(
  onEvent: ((event: StewardProgressEvent) => void) | undefined,
  event: StewardProgressEvent,
) {
  if (!onEvent) return;
  try {
    onEvent(event);
  } catch {
    // Best-effort progress callback must never interrupt state transitions.
  }
}

async function repairOnce(
  ops: Operations,
  snapshot: Snapshot,
  signal: AbortSignal,
  onEvent?: (event: StewardProgressEvent) => void,
) {
  if (!ops.repair) throw new Error("Missing repair operation");
  safeEmit(onEvent, {
    type: "repair_start",
    head: snapshot.head,
    failedChecks: [...snapshot.failedChecks],
  });
  signal.throwIfAborted();
  let files: string[];
  try {
    files = await ops.repair(snapshot, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof ObservationChanged)) throw error;
    return sameTarget(snapshot, error.current)
      ? { status: "changed", snapshot: error.current }
      : stale(snapshot, error.current);
  }
  signal.throwIfAborted();
  const status = files.length ? "local_candidate" : "not_reproduced";
  const head = snapshot.head;
  try {
    const current = await ops.observe(signal);
    signal.throwIfAborted();
    if (!sameTarget(snapshot, current)) return { ...stale(snapshot, current), files };
    return { status, snapshot: current, files };
  } catch (error) {
    signal.throwIfAborted();
    return {
      status,
      files,
      verification: "unavailable",
      head,
      error: error instanceof Error ? redact(error.message) : "Failed to refresh PR",
    };
  }
}

async function confirm(
  ops: Operations,
  snapshot: Snapshot,
  quietUntil: number | undefined,
  signal: AbortSignal,
  onEvent?: (event: StewardProgressEvent) => void,
) {
  if (!ops.gate) return { status: "gate_required", snapshot };
  const head = snapshot.head;
  safeEmit(onEvent, { type: "gate_check", head });
  signal.throwIfAborted();
  const gate = await ops.gate(head, signal);
  signal.throwIfAborted();
  if (!gate.may_land || gate.blocked_by.length || gate.head_sha !== head)
    return { status: "blocked", snapshot, gate };
  const last = await ops.observe(signal);
  signal.throwIfAborted();
  if (!sameTarget(snapshot, last)) return stale(snapshot, last);
  const now = performance.now();
  if (
    !green(last) ||
    readyDelay(last) > 0 ||
    !isDeepStrictEqual(snapshot.evidence, last.evidence) ||
    (quietUntil !== undefined && now < quietUntil)
  ) {
    return { status: "changed", snapshot: last };
  }
  return { status: "ready", snapshot: last, gate };
}

async function tick(
  ops: Operations,
  state: WaitState,
  signal: AbortSignal,
  onEvent?: (event: StewardProgressEvent) => void,
) {
  const snapshot = await ops.observe(signal);
  signal.throwIfAborted();
  if (state.expectedHead && snapshot.head !== state.expectedHead)
    return { done: { status: "stale", head: state.expectedHead, snapshot } };
  state.initial ??= snapshot;
  if (!sameTarget(state.initial, snapshot)) return { done: stale(state.initial, snapshot) };
  if (snapshot.draft) return { done: { status: "blocked", snapshot } };
  if (snapshot.state === "failed" && ops.repair && snapshot.failedChecks.length)
    return { repair: snapshot };
  if (!green(snapshot)) {
    state.quietUntil = undefined;
    if (snapshot.state === "pending") return { pending: snapshot, minimum: 0 };
    return { done: { status: snapshot.state === "green" ? "blocked" : snapshot.state, snapshot } };
  }
  const now = performance.now();
  const requestedDelay = readyDelay(snapshot);
  if (requestedDelay > 0) {
    state.quietUntil = Math.max(state.quietUntil ?? 0, now + requestedDelay);
  }
  const remaining = state.quietUntil !== undefined ? state.quietUntil - now : 0;
  if (remaining > 0) return { pending: snapshot, minimum: remaining };
  return { done: await confirm(ops, snapshot, state.quietUntil, signal, onEvent) };
}

async function readTick(
  ops: Operations,
  state: WaitState,
  signal: AbortSignal,
  waitSeconds: number,
  onEvent?: (event: StewardProgressEvent) => void,
) {
  try {
    const result = await tick(ops, state, signal, onEvent);
    state.throttles = 0;
    return result;
  } catch (error) {
    if (!(error instanceof ProviderRetry) || !waitSeconds) throw error;
    state.quietUntil = undefined;
    if (!Number.isFinite(error.retryAfterMs) || error.retryAfterMs < 0)
      throw new Error("Invalid provider retry delay");
    let minimum = error.retryAfterMs;
    if (error.rateLimited) {
      if (state.throttles >= 5) throw error;
      if (state.throttles > 0) minimum = Math.max(minimum, 60_000 * 2 ** state.throttles);
      state.throttles++;
    }
    return { done: undefined, repair: undefined, pending: undefined, minimum };
  }
}

async function waitForChange(
  ops: Operations,
  pending: Snapshot | undefined,
  bounded: number,
  stop: AbortSignal,
) {
  if (ops.event && pending?.state === "pending" && bounded > 1000) {
    // Attach first. GitHub does not replay events that occur before subscription.
    const started = performance.now();
    await ops.event(bounded, stop);
    const cooldown = 1000 - (performance.now() - started);
    if (cooldown > 0) await pause(cooldown, stop);
  } else await pause(bounded, stop);
}

function computeWaitSlice(
  minimum: number,
  interval: number,
  deadline: number,
): { bounded: number; remainingMs: number } {
  const delay = minimum > 0 ? minimum : interval * (0.9 + Math.random() * 0.2);
  const remainingMs = Math.max(0, deadline - performance.now());
  return { bounded: Math.max(1, Math.min(remainingMs, delay)), remainingMs };
}

function emitWaitTick(
  onEvent: ((event: StewardProgressEvent) => void) | undefined,
  attempt: number,
  head: string | undefined,
  pending: Snapshot | undefined,
  bounded: number,
  remainingMs: number,
) {
  safeEmit(onEvent, {
    type: "wait_tick",
    attempt,
    head,
    state: pending ? pending.state : "retry",
    delayMs: Math.ceil(bounded),
    remainingMs: Math.ceil(remainingMs),
    reasons: pending ? pending.reasons : ["Temporary GitHub error or quota limit"],
  });
}

function validateWaitOptions(waitSeconds: number, expectedHead?: string) {
  if (!Number.isSafeInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 86400)
    throw new Error("Wait must be 0 to 86400 seconds");
  if (expectedHead !== undefined && !oid.safeParse(expectedHead).success)
    throw new Error("Expected a full lowercase PR head SHA");
}

export async function steward(
  ops: Operations,
  waitSeconds: number,
  signal: AbortSignal,
  options?: StewardOptions,
) {
  const expectedHead = options?.expectedHead;
  validateWaitOptions(waitSeconds, expectedHead);
  const onEvent = options?.onEvent ?? ops.onEvent;
  const deadline = performance.now() + waitSeconds * 1000;
  const controller = new AbortController();
  const stop = AbortSignal.any([signal, controller.signal]);
  const expire = () => controller.abort(new Error("PR wait deadline expired"));
  const timer = waitSeconds ? setTimeout(expire, waitSeconds * 1000) : undefined;
  const state: WaitState = { expectedHead, throttles: 0 };
  let interval = 5000;
  let attempt = 0;
  function check() {
    if (waitSeconds && performance.now() >= deadline) expire();
    stop.throwIfAborted();
  }
  try {
    for (;;) {
      check();
      attempt += 1;
      const result = await readTick(ops, state, stop, waitSeconds, onEvent);
      check();
      if (result.done) return result.done;
      // Local work has its own budgets. No path from here can replay an edit.
      if (result.repair) return repairOnce(ops, result.repair, signal, onEvent);
      if (!waitSeconds) return { status: "pending", snapshot: result.pending };
      const { bounded, remainingMs } = computeWaitSlice(result.minimum, interval, deadline);
      emitWaitTick(onEvent, attempt, state.initial?.head, result.pending, bounded, remainingMs);
      check();
      await waitForChange(ops, result.pending, bounded, stop);
      if (result.minimum <= 0) interval = Math.min(interval * 2, 60_000);
    }
  } catch (error) {
    stop.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
