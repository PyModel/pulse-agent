import { afterEach, expect, it, vi } from "vitest";
import { ProviderRetry } from "../../src/pr/provider.js";
import { steward } from "../../src/pr/steward.js";
import type { Snapshot } from "../../src/pr/types.js";

const head = "a".repeat(40);
const next = "b".repeat(40);
function snapshot(state: Snapshot["state"], sha = head): Snapshot {
  return {
    head: sha,
    state,
    reasons: [],
    failedChecks: state === "failed" ? ["unit"] : [],
    draft: false,
  };
}
const pass = { pr: 1, head_sha: head, may_land: true, blocked_by: [], verdict: "0_HUMAN" };
const signal = new AbortController().signal;
afterEach(() => vi.useRealTimers());

it("checks 10,000 seeded histories against independent readiness conditions", async () => {
  let seed = 237;
  const pick = (n: number) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
  const states = ["green", "failed", "pending", "blocked"] as const;
  let ready = 0;
  for (let i = 0; i < 10000; i++) {
    const first = snapshot(states[pick(4)] ?? "blocked");
    const second = snapshot(states[pick(4)] ?? "blocked", pick(3) ? head : next);
    first.draft = !pick(6);
    second.draft = !pick(6);
    const policy = {
      ...pass,
      head_sha: pick(4) ? head : next,
      may_land: !!pick(3),
      blocked_by: pick(5) ? [] : ["approval"],
    };
    let reads = 0;
    const result = await steward(
      { observe: async () => (reads++ ? second : first), gate: async () => policy },
      0,
      signal,
    );
    const valid =
      [first, second].every((s) => s.state === "green" && s.head === head && !s.draft) &&
      policy.may_land &&
      policy.head_sha === head &&
      !policy.blocked_by.length;
    if ((result.status === "ready") !== valid) throw new Error(`Seed 237 case ${i}`);
    if (valid) ready++;
  }
  expect(ready).toBeGreaterThan(100);
});
it("cannot promote a repair or a non-reproduction to ready", async () => {
  for (const files of [[], ["a.ts"]]) {
    let reads = 0;
    const result = await steward(
      {
        observe: async () => snapshot(reads++ ? "green" : "failed"),
        repair: async () => files,
        gate: async () => pass,
      },
      0,
      signal,
    );
    expect(result.status).toBe(files.length ? "local_candidate" : "not_reproduced");
  }
});
it("waits at least Retry-After, then confirms the current head", async () => {
  vi.useFakeTimers();
  let reads = 0;
  const result = steward(
    {
      observe: async () => {
        if (!reads++) throw new ProviderRetry(17000);
        return snapshot("green");
      },
      gate: async () => pass,
    },
    30,
    signal,
  );
  await vi.advanceTimersByTimeAsync(16999);
  expect(reads).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect((await result).status).toBe("ready");
  expect(reads).toBe(3);
  expect(vi.getTimerCount()).toBe(0);
});
it("enforces quiet time and invalidates head changes", async () => {
  vi.useFakeTimers();
  let reads = 0;
  const result = steward(
    {
      observe: async () => ({ ...snapshot("green", reads++ ? next : head), readyDelayMs: 13000 }),
      gate: async () => pass,
    },
    30,
    signal,
  );
  await vi.advanceTimersByTimeAsync(12999);
  expect(reads).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect((await result).status).toBe("stale");
});
it("enforces deadline even inside an active request", async () => {
  vi.useFakeTimers();
  const result = steward(
    {
      observe: (s) =>
        new Promise((_, reject) => s.addEventListener("abort", () => reject(s.reason))),
    },
    1,
    signal,
  );
  const check = expect(result).rejects.toThrow("deadline");
  await vi.advanceTimersByTimeAsync(1000);
  await check;
});
it("cancels a pending wait without further polling", async () => {
  const c = new AbortController();
  const observe = vi.fn(async () => snapshot("pending"));
  const result = steward({ observe }, 60, c.signal);
  await Promise.resolve();
  c.abort(new Error("stop now"));
  await expect(result).rejects.toThrow("stop now");
  expect(observe).toHaveBeenCalledTimes(1);
});
it("propagates authorization failures without retry", async () => {
  const observe = vi.fn(async () => {
    throw new Error("denied");
  });
  await expect(steward({ observe }, 60, signal)).rejects.toThrow("denied");
  expect(observe).toHaveBeenCalledTimes(1);
});

it("never replays local repairs on a transient post-repair read failure", async () => {
  let reads = 0;
  const repair = vi.fn(async () => ["file.ts"]);
  const result = await steward(
    {
      observe: async () => {
        if (++reads === 2) throw new ProviderRetry(1);
        return snapshot(reads === 1 ? "failed" : "green");
      },
      repair,
      gate: async () => pass,
    },
    1,
    signal,
  );
  expect(result.status).toBe("local_candidate");
  expect(repair).toHaveBeenCalledTimes(1);
  expect(reads).toBe(2);
});

it("treats an event as a wakeup and reads fresh evidence", async () => {
  vi.useFakeTimers();
  const event = vi.fn(async () => {});
  let reads = 0;
  const result = steward(
    { event, observe: async () => snapshot(reads++ ? "failed" : "pending") },
    30,
    signal,
  );
  await vi.advanceTimersByTimeAsync(1000);
  expect((await result).status).toBe("failed");
  expect(reads).toBe(2);
  expect(event).toHaveBeenCalledTimes(1);
});
