import { ProviderRetry } from "./provider.js";
import type { Gate, Snapshot } from "./types.js";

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
}

interface WaitState {
  head?: string;
  quietSince?: number;
}

function green(snapshot: Snapshot) {
  return snapshot.state === "green" && !snapshot.draft && !snapshot.failedChecks.length;
}

async function repairOnce(ops: Operations, snapshot: Snapshot, signal: AbortSignal) {
  if (!ops.repair) throw new Error("Missing repair operation");
  const files = await ops.repair(snapshot, signal);
  signal.throwIfAborted();
  const status = files.length ? "local_candidate" : "not_reproduced";
  const head = snapshot.head;
  try {
    const current = await ops.observe(signal);
    signal.throwIfAborted();
    if (current.head !== head) return { status: "stale", head, snapshot: current, files };
    return { status, snapshot: current, files };
  } catch (error) {
    signal.throwIfAborted();
    return {
      status,
      files,
      verification: "unavailable",
      head,
      error: error instanceof Error ? error.message : "Failed to refresh PR",
    };
  }
}

async function confirm(
  ops: Operations,
  snapshot: Snapshot,
  quietSince: number,
  signal: AbortSignal,
) {
  if (!ops.gate) return { status: "gate_required", snapshot };
  const head = snapshot.head;
  const gate = await ops.gate(head, signal);
  signal.throwIfAborted();
  if (!gate.may_land || gate.blocked_by.length || gate.head_sha !== head)
    return { status: "blocked", snapshot, gate };
  const last = await ops.observe(signal);
  signal.throwIfAborted();
  if (last.head !== head) return { status: "stale", head, snapshot: last };
  if (!green(last) || (last.readyDelayMs ?? 0) > performance.now() - quietSince)
    return { status: "changed", snapshot: last };
  return { status: "ready", snapshot: last, gate };
}

async function tick(ops: Operations, state: WaitState, signal: AbortSignal) {
  const snapshot = await ops.observe(signal);
  signal.throwIfAborted();
  state.head ??= snapshot.head;
  if (snapshot.head !== state.head)
    return { done: { status: "stale", head: state.head, snapshot } };
  if (snapshot.state === "failed" && ops.repair && snapshot.failedChecks.length)
    return { repair: snapshot };
  if (!green(snapshot)) {
    state.quietSince = undefined;
    if (snapshot.state === "pending") return { pending: snapshot, minimum: 0 };
    return { done: { status: snapshot.state === "green" ? "blocked" : snapshot.state, snapshot } };
  }
  state.quietSince ??= performance.now();
  const minimum = (snapshot.readyDelayMs ?? 0) - (performance.now() - state.quietSince);
  if (minimum > 0) return { pending: snapshot, minimum };
  return { done: await confirm(ops, snapshot, state.quietSince, signal) };
}

async function readTick(
  ops: Operations,
  state: WaitState,
  signal: AbortSignal,
  waitSeconds: number,
) {
  try {
    return await tick(ops, state, signal);
  } catch (error) {
    if (!(error instanceof ProviderRetry) || !waitSeconds) throw error;
    state.quietSince = undefined;
    if (!Number.isFinite(error.retryAfterMs) || error.retryAfterMs < 0)
      throw new Error("Invalid provider retry delay");
    return { done: undefined, repair: undefined, pending: undefined, minimum: error.retryAfterMs };
  }
}

async function waitForChange(
  ops: Operations,
  pending: Snapshot | undefined,
  bounded: number,
  stop: AbortSignal,
) {
  if (ops.event && pending?.state === "pending" && bounded > 1000) {
    await pause(1000, stop);
    await ops.event(bounded - 1000, stop);
  } else await pause(bounded, stop);
}

export async function steward(ops: Operations, waitSeconds: number, signal: AbortSignal) {
  if (!Number.isSafeInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 86400)
    throw new Error("Wait must be 0 to 86400 seconds");
  const deadline = performance.now() + waitSeconds * 1000;
  const controller = new AbortController();
  const stop = AbortSignal.any([signal, controller.signal]);
  const expire = () => controller.abort(new Error("PR wait deadline expired"));
  const timer = waitSeconds ? setTimeout(expire, waitSeconds * 1000) : undefined;
  const state: WaitState = {};
  let interval = 5000;
  function check() {
    if (waitSeconds && performance.now() >= deadline) expire();
    stop.throwIfAborted();
  }
  try {
    for (;;) {
      check();
      const result = await readTick(ops, state, stop, waitSeconds);
      check();
      if (result.done) return result.done;
      // Local work has its own budgets. No path from here can replay an edit.
      if (result.repair) return repairOnce(ops, result.repair, signal);
      if (!waitSeconds) return { status: "pending", snapshot: result.pending };
      const delay = Math.max(interval * (0.9 + Math.random() * 0.2), result.minimum);
      const bounded = Math.max(1, Math.min(deadline - performance.now(), delay));
      await waitForChange(ops, result.pending, bounded, stop);
      interval = Math.min(interval * 2, 60_000);
    }
  } catch (error) {
    stop.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
