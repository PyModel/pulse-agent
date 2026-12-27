import { afterEach, expect, it, vi } from "vitest";
import { ProviderRetry } from "../../src/pr/provider.js";
import { steward } from "../../src/pr/steward.js";
import type { Snapshot, StewardProgressEvent } from "../../src/pr/types.js";

const head = "a".repeat(40);
const next = "b".repeat(40);
const target = { baseBranch: "main", baseTipOid: next, baseRefOid: next, headRepo: "owner/demo" };
const evidence: NonNullable<Snapshot["evidence"]> = {
  checks: [{ name: "unit", conclusion: "SUCCESS", checkRunId: "CR_1", runId: "7" }],
  required: ["unit"],
  approvalIds: ["PRR_1"],
  requirements: {
    approvals: { current: 1, requiredCount: 1 },
    conversationsResolved: { resolved: true, unresolvedCount: 0 },
  },
  reviewDecision: "APPROVED",
};

function snapshot(state: Snapshot["state"], sha = head): Snapshot {
  return {
    head: sha,
    target,
    evidence,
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
        repair: { check: "unit", run: async () => files },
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
      repair: { check: "unit", run: repair },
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
  await vi.advanceTimersByTimeAsync(0);
  expect(event).toHaveBeenCalledTimes(1);
  expect(reads).toBe(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect((await result).status).toBe("failed");
  expect(reads).toBe(2);
  expect(event).toHaveBeenCalledTimes(1);
});

it("honors a refreshed readyDelayMs extension instead of declaring ready prematurely (R91)", async () => {
  vi.useFakeTimers();
  let reads = 0;
  const responses: Snapshot[] = [
    { ...snapshot("green"), readyDelayMs: 10_000 },
    // At t=10s, Shepherd still reports 5s remaining (refreshed delay on the same head).
    { ...snapshot("green"), readyDelayMs: 5_000 },
    snapshot("green"),
    snapshot("green"),
  ];
  const result = steward(
    {
      observe: async () => responses[reads++] ?? snapshot("green"),
      gate: async () => pass,
    },
    30,
    signal,
  );
  await vi.advanceTimersByTimeAsync(10_000);
  expect(reads).toBe(2);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(reads).toBe(2);
  await vi.advanceTimersByTimeAsync(1);
  expect((await result).status).toBe("ready");
  expect(reads).toBe(4);
});

it("returns changed when final confirmation observation re-introduces readyDelayMs (R91)", async () => {
  vi.useFakeTimers();
  let reads = 0;
  const responses: Snapshot[] = [
    { ...snapshot("green"), readyDelayMs: 10_000 },
    snapshot("green"),
    // Final confirmation read suddenly reports a new delay.
    { ...snapshot("green"), readyDelayMs: 4_000 },
  ];
  const result = steward(
    {
      observe: async () => responses[reads++] ?? snapshot("green"),
      gate: async () => pass,
    },
    30,
    signal,
  );
  await vi.advanceTimersByTimeAsync(10_000);
  expect((await result).status).toBe("changed");
});

it("sleeps exact readyDelayMs or Retry-After instead of flooring with 60s backoff interval (R92)", async () => {
  vi.useFakeTimers();
  const randSpy = vi.spyOn(Math, "random").mockReturnValue(0.5);
  try {
    let reads = 0;
    const result = steward(
      {
        observe: async () => {
          const idx = reads++;
          // Escalate backoff across 4 pending reads (5s -> 10s -> 20s -> 40s -> next interval is 60s).
          if (idx < 4) return snapshot("pending");
          if (idx === 4) return { ...snapshot("green"), readyDelayMs: 2_000 };
          if (idx === 5) throw new ProviderRetry(1_500);
          return snapshot("green");
        },
        gate: async () => pass,
      },
      300,
      signal,
    );
    for (const ms of [5_000, 10_000, 20_000, 40_000]) {
      await vi.advanceTimersByTimeAsync(ms);
    }
    expect(reads).toBe(5);
    // Next wait must be exact 2000ms (NOT 60_000ms backoff!).
    await vi.advanceTimersByTimeAsync(1_999);
    expect(reads).toBe(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toBe(6);
    // Next wait from ProviderRetry(1500) must be exact 1500ms (NOT 60_000ms!).
    await vi.advanceTimersByTimeAsync(1_499);
    expect(reads).toBe(6);
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).status).toBe("ready");
    expect(reads).toBe(8);
  } finally {
    randSpy.mockRestore();
  }
});

it("falls back to backoff interval when ProviderRetry has zero delay (R92)", async () => {
  vi.useFakeTimers();
  const randSpy = vi.spyOn(Math, "random").mockReturnValue(0.5);
  try {
    let reads = 0;
    const result = steward(
      {
        observe: async () => {
          if (!reads++) throw new ProviderRetry(0);
          return snapshot("green");
        },
        gate: async () => pass,
      },
      30,
      signal,
    );
    await vi.advanceTimersByTimeAsync(4_999);
    expect(reads).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).status).toBe("ready");
  } finally {
    randSpy.mockRestore();
  }
});

it("streams structured StewardProgressEvent callbacks via options and ops (EN12)", async () => {
  vi.useFakeTimers();
  const events: StewardProgressEvent[] = [];
  let reads = 0;
  const result = steward(
    {
      observe: async () => {
        const idx = reads++;
        if (idx === 0) return { ...snapshot("green"), readyDelayMs: 2_000 };
        return snapshot("green");
      },
      gate: async () => pass,
    },
    30,
    signal,
    { onEvent: (event) => events.push(event) },
  );
  await vi.advanceTimersByTimeAsync(2_000);
  expect((await result).status).toBe("ready");
  expect(events.map((e) => e.type)).toEqual(["wait_tick", "gate_check"]);
  expect(events[0]).toMatchObject({ type: "wait_tick", attempt: 1, head, delayMs: 2000 });

  // Also verify onEvent on Operations (StewardPorts) during repair_start
  const repairEvents: StewardProgressEvent[] = [];
  let rReads = 0;
  const rOut = await steward(
    {
      observe: async () => snapshot(rReads++ ? "green" : "failed"),
      repair: { check: "unit", run: async () => ["a.ts"] },
      onEvent: (event) => repairEvents.push(event),
    },
    0,
    signal,
  );
  expect(rOut.status).toBe("local_candidate");
  expect(repairEvents).toEqual([{ type: "repair_start", head, failedChecks: ["unit"] }]);
});

it("refuses a draft before the repair callback", async () => {
  const repair = vi.fn(async () => ["src.ts"]);
  const result = await steward(
    {
      observe: async () => ({ ...snapshot("failed"), draft: true }),
      repair: { check: "unit", run: repair },
    },
    0,
    signal,
  );
  expect(repair).not.toHaveBeenCalled();
  expect(result.status).toBe("blocked");
});

it("does not act on a repair_start callback that cancels the operation", async () => {
  const controller = new AbortController();
  const repair = vi.fn(async () => ["a"]);
  await expect(
    steward(
      {
        observe: async () => snapshot("failed"),
        repair: { check: "unit", run: repair },
        onEvent: () => controller.abort(new Error("cancel")),
      },
      0,
      controller.signal,
    ),
  ).rejects.toThrow("cancel");
  expect(repair).not.toHaveBeenCalled();
});

it("never confirms a malformed final countdown", async () => {
  let reads = 0;
  const result = steward(
    {
      observe: async () => ({ ...snapshot("green"), readyDelayMs: reads++ ? Number.NaN : 0 }),
      gate: async () => pass,
    },
    0,
    signal,
  );
  await expect(result).rejects.toThrow(/delay/i);
});

it.each([
  ["base branch", { target: { ...target, baseBranch: "prod" } }, "stale"],
  ["live base", { target: { ...target, baseTipOid: head } }, "stale"],
  ["recorded base", { target: { ...target, baseRefOid: head } }, "stale"],
  [
    "check",
    {
      evidence: {
        ...evidence,
        checks: [{ name: "unit", conclusion: "SUCCESS" as const, checkRunId: "CR_2", runId: "7" }],
      },
    },
    "changed",
  ],
  ["required checks", { evidence: { ...evidence, required: [] } }, "changed"],
  [
    "resolved feedback",
    {
      evidence: {
        ...evidence,
        resolvedThreads: [{ id: "PRRT_123", isOutdated: false, commentIds: ["PRRC_1"] }],
      },
    },
    "changed",
  ],
  [
    "minimized comments",
    {
      evidence: {
        ...evidence,
        minimizedCommentIds: ["IC_1"],
      },
    },
    "changed",
  ],
  ["approval", { evidence: { ...evidence, approvalIds: ["PRR_2"] } }, "changed"],
] satisfies [string, Partial<Snapshot>, string][])(
  "does not return ready when the %s changes while the gate runs",
  async (_kind, patch, expected) => {
    let reads = 0;
    const first = { ...snapshot("green"), target, evidence };
    const result = await steward(
      {
        observe: async () => (reads++ ? { ...first, ...patch } : first),
        gate: async () => pass,
      },
      0,
      signal,
    );
    expect(result.status).toBe(expected);
  },
);

it("retains the first base through pending and throttled reads", async () => {
  vi.useFakeTimers();
  let reads = 0;
  const repair = vi.fn(async () => ["file"]);
  const result = steward(
    {
      observe: async () => {
        if (!reads++) return { ...snapshot("pending"), target };
        if (reads === 2) throw new ProviderRetry(1000);
        return { ...snapshot("failed"), target: { ...target, baseTipOid: head } };
      },
      repair: { check: "unit", run: repair },
    },
    20,
    signal,
  );
  await vi.advanceTimersByTimeAsync(7000);
  expect((await result).status).toBe("stale");
  expect(repair).not.toHaveBeenCalled();
});

it("bounds repeated quota responses and backs off without subscribing", async () => {
  vi.useFakeTimers();
  const observe = vi.fn(async () => {
    throw new ProviderRetry(60_000, true);
  });
  const event = vi.fn(async () => {});
  const waits: number[] = [];
  const done = steward(
    {
      observe,
      event,
      onEvent: (e) => {
        if (e.type === "wait_tick") waits.push(e.delayMs);
      },
    },
    3600,
    signal,
  );
  const assertion = expect(done).rejects.toThrow(/quota/i);
  await vi.advanceTimersByTimeAsync(3600_000);
  await assertion;
  expect(waits).toEqual([60000, 120000, 240000, 480000, 960000]);
  expect(event).not.toHaveBeenCalled();
  expect(observe).toHaveBeenCalledTimes(6);
  expect(vi.getTimerCount()).toBe(0);
});

it("reports the original target on a later head change with --expect-head", async () => {
  vi.useFakeTimers();
  let reads = 0;
  const done = steward(
    {
      observe: async () => ({ ...snapshot("pending", reads++ ? next : head), target }),
    },
    10,
    signal,
    { expectedHead: head },
  );
  await vi.advanceTimersByTimeAsync(6000);
  expect(await done).toMatchObject({
    status: "stale",
    head,
    previousTarget: target,
    snapshot: { head: next },
  });
});

it.each(["target", "evidence"] as const)(
  "does not call the gate for green without %s",
  async (field) => {
    const gate = vi.fn(async () => pass);
    const result = await steward(
      {
        observe: async () => ({ ...snapshot("green"), target, evidence, [field]: undefined }),
        gate,
      },
      0,
      signal,
    );
    expect(result.status).toBe("blocked");
    expect(gate).not.toHaveBeenCalled();
  },
);

it.each(["gate_check", "gate"] as const)(
  "does not start another operation if %s consumes the wait budget",
  async (stage) => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      const observe = vi.fn(async () => ({ ...snapshot("green"), target, evidence }));
      const gate = vi.fn(async () => {
        now = 1001;
        return pass;
      });
      await expect(
        steward(
          {
            observe,
            gate,
            onEvent: (event) => {
              if (event.type === stage) now = 1001;
            },
          },
          1,
          signal,
        ),
      ).rejects.toThrow(/deadline/);
      expect(gate).toHaveBeenCalledTimes(stage === "gate" ? 1 : 0);
      expect(observe).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  },
);

it.each(["quota", "countdown"])(
  "honors the monotonic %s minimum after an early timer",
  async (source) => {
    vi.useFakeTimers();
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    let reads = 0;
    try {
      const done = steward(
        {
          observe: async () => {
            if (reads++) return snapshot("green");
            if (source === "quota") throw new ProviderRetry(1000, true);
            return { ...snapshot("green"), readyDelayMs: 1000 };
          },
          gate: async () => pass,
        },
        10,
        signal,
      );
      await vi.advanceTimersByTimeAsync(0);
      now = 999;
      await vi.advanceTimersByTimeAsync(1000);
      expect(reads).toBe(1);
      now = 1000;
      await vi.advanceTimersByTimeAsync(1);
      expect((await done).status).toBe("ready");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      clock.mockRestore();
    }
  },
);
