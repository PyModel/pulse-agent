// SPDX-License-Identifier: MIT
import { isDeepStrictEqual } from "node:util";
import { redact } from "../util.js";
import { ObservationChanged, hasGreenEvidence, oid, sameTarget } from "./evidence.js";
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

interface RepairAction {
  check: string;
  run: (snapshot: Snapshot, signal: AbortSignal) => Promise<string[]>;
}

export interface Operations {
  event?: (ms: number, signal: AbortSignal) => Promise<void>;
  observe: (signal: AbortSignal) => Promise<Snapshot>;
  gate?: (head: string, signal: AbortSignal) => Promise<Gate>;
  repair?: RepairAction;
  onEvent?: (event: StewardProgressEvent) => void;
}

export interface StewardOptions {
  expectedHead?: string;
  onEvent?: (event: StewardProgressEvent) => void;
}

type WatchStep =
  | { status: "wait"; snapshot: Snapshot; minimum: number }
  | { status: "retry"; minimum: number }
  | { status: "repair"; snapshot: Snapshot; action: RepairAction }
  | { status: "stale"; snapshot: Snapshot; head: string; previousTarget?: Snapshot["target"] }
  | { status: "ready"; snapshot: Snapshot; gate: Gate }
  | { status: "blocked"; snapshot: Snapshot; gate?: Gate }
  | { status: "failed" | "changed" | "gate_required"; snapshot: Snapshot };

function readyDelay(snapshot: Snapshot): number {
  const delay = snapshot.readyDelayMs ?? 0;
  if (!Number.isFinite(delay) || delay < 0) throw new Error("Invalid ready delay");
  return delay;
}

function stale(initial: Snapshot, snapshot: Snapshot) {
  return { status: "stale" as const, head: initial.head, previousTarget: initial.target, snapshot };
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
  action: RepairAction,
  observe: Operations["observe"],
  snapshot: Snapshot,
  signal: AbortSignal,
  onEvent?: (event: StewardProgressEvent) => void,
) {
  safeEmit(onEvent, {
    type: "repair_start",
    head: snapshot.head,
    failedChecks: [...snapshot.failedChecks],
  });
  signal.throwIfAborted();
  let files: string[];
  try {
    files = await action.run(snapshot, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof ObservationChanged)) throw error;
    return sameTarget(snapshot, error.current)
      ? { status: "changed" as const, snapshot: error.current }
      : stale(snapshot, error.current);
  }
  signal.throwIfAborted();
  const status: "local_candidate" | "not_reproduced" = files.length
    ? "local_candidate"
    : "not_reproduced";
  const head = snapshot.head;
  try {
    const current = await observe(signal);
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

function readWindow(seconds: number, external: AbortSignal) {
  const deadline = seconds ? performance.now() + seconds * 1000 : Number.POSITIVE_INFINITY;
  const controller = new AbortController();
  const signal = AbortSignal.any([external, controller.signal]);
  const expire = () => controller.abort(new Error("PR wait deadline expired"));
  const timer = seconds ? setTimeout(expire, seconds * 1000) : undefined;
  function check() {
    // Synchronous work can exhaust the budget before the timer gets a turn.
    const remaining = deadline - performance.now();
    if (remaining <= 0) expire();
    signal.throwIfAborted();
    return remaining;
  }
  return { signal, check, close: () => clearTimeout(timer) };
}

type ReadWindow = ReturnType<typeof readWindow>;

async function confirm(
  ops: Operations,
  snapshot: Snapshot,
  window: ReadWindow,
): Promise<WatchStep> {
  if (!ops.gate) return { status: "gate_required", snapshot };
  const { head } = snapshot;
  safeEmit(ops.onEvent, { type: "gate_check", head });
  window.check();
  const gate = await ops.gate(head, window.signal);
  window.check();
  if (!gate.may_land || gate.blocked_by.length || gate.head_sha !== head)
    return { status: "blocked", snapshot, gate };
  const last = await ops.observe(window.signal);
  window.check();
  if (!sameTarget(snapshot, last)) return stale(snapshot, last);
  if (
    !hasGreenEvidence(last) ||
    readyDelay(last) > 0 ||
    !isDeepStrictEqual(snapshot.evidence, last.evidence)
  )
    return { status: "changed", snapshot: last };
  return { status: "ready", snapshot: last, gate };
}

function decide(
  ops: Operations,
  snapshot: Snapshot,
  window: ReadWindow,
): WatchStep | Promise<WatchStep> {
  if (snapshot.draft) return { status: "blocked", snapshot };
  switch (snapshot.state) {
    case "pending":
      return { status: "wait", snapshot, minimum: 0 };
    case "blocked":
      return { status: "blocked", snapshot };
    case "failed":
      return ops.repair && snapshot.failedChecks.includes(ops.repair.check)
        ? { status: "repair", action: ops.repair, snapshot }
        : { status: "failed", snapshot };
    case "green": {
      if (!hasGreenEvidence(snapshot)) return { status: "blocked", snapshot };
      const minimum = readyDelay(snapshot);
      return minimum > 0 ? { status: "wait", snapshot, minimum } : confirm(ops, snapshot, window);
    }
  }
}

function retryDelay(error: ProviderRetry, throttles: number) {
  const minimum = error.retryAfterMs;
  if (!Number.isFinite(minimum) || minimum < 0) throw new Error("Invalid provider retry delay");
  if (!error.rateLimited) return minimum;
  if (throttles >= 5) throw error;
  return throttles ? Math.max(minimum, 60_000 * 2 ** throttles) : minimum;
}

async function waitForChange(
  ops: Operations,
  pending: Snapshot | undefined,
  bounded: number,
  stop: AbortSignal,
) {
  const started = performance.now();
  let minimum = bounded;
  if (ops.event && pending?.state === "pending" && bounded > 1000) {
    minimum = 1000;
    await ops.event(bounded, stop);
  }
  // A timer can wake early. Only an event can shorten a normal poll interval.
  const until = started + minimum;
  let remaining = until - performance.now();
  while (remaining > 0) {
    await pause(remaining, stop);
    remaining = until - performance.now();
  }
}

async function waitForNextRead(
  ops: Operations,
  window: ReadWindow,
  step: Extract<WatchStep, { status: "wait" | "retry" }>,
  attempt: number,
  interval: number,
  head?: string,
) {
  const pending = step.status === "wait" ? step.snapshot : undefined;
  const delay = step.minimum || interval * (0.9 + Math.random() * 0.2);
  const remaining = window.check();
  const bounded = Math.min(delay, remaining);
  safeEmit(ops.onEvent, {
    type: "wait_tick",
    attempt,
    head,
    state: pending?.state ?? "retry",
    delayMs: Math.ceil(bounded),
    remainingMs: Math.ceil(remaining),
    reasons: pending ? [...pending.reasons] : ["Temporary GitHub error or quota limit"],
  });
  window.check();
  await waitForChange(ops, pending, bounded, window.signal);
  return step.minimum ? interval : Math.min(interval * 2, 60_000);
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
  const ports = { ...ops, onEvent: options?.onEvent ?? ops.onEvent };
  const window = readWindow(waitSeconds, signal);
  let initial: Snapshot | undefined;
  let throttles = 0;
  let interval = 5000;

  async function read(): Promise<WatchStep> {
    try {
      const snapshot = await ports.observe(window.signal);
      window.check();
      if (initial && !sameTarget(initial, snapshot)) return stale(initial, snapshot);
      if (expectedHead && snapshot.head !== expectedHead)
        return { status: "stale", head: expectedHead, snapshot };
      initial ??= snapshot;
      const step = await decide(ports, snapshot, window);
      throttles = 0;
      return step;
    } catch (error) {
      window.check();
      if (!(error instanceof ProviderRetry) || !waitSeconds) throw error;
      const minimum = retryDelay(error, throttles);
      if (error.rateLimited) throttles++;
      return { status: "retry", minimum };
    }
  }

  try {
    for (let attempt = 1; ; attempt++) {
      window.check();
      const step = await read();
      window.check();
      switch (step.status) {
        case "repair":
          // Admission ends the read loop. Local work has its own budget and cannot replay.
          return repairOnce(step.action, ports.observe, step.snapshot, signal, ports.onEvent);
        case "retry":
        case "wait":
          if (step.status === "wait" && !waitSeconds)
            return { status: "pending" as const, snapshot: step.snapshot };
          interval = await waitForNextRead(ports, window, step, attempt, interval, initial?.head);
          break;
        default:
          return step;
      }
    }
  } catch (error) {
    window.signal.throwIfAborted();
    throw error;
  } finally {
    window.close();
  }
}
