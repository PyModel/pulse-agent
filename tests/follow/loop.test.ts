// SPDX-License-Identifier: MIT
import { expect, it, vi } from "vitest";
import type { Snapshot } from "../../src/pr/types.js";
import { follow, type OperationsForFollow } from "../../src/follow/loop.js";
import { WorkflowPending } from "../../src/follow/github.js";
import type { Journal } from "../../src/follow/journal.js";
import { planSchema } from "../../src/follow/plan.js";
const head = "a".repeat(40),
  next = "b".repeat(40),
  base = "c".repeat(40),
  merged = "d".repeat(40);
const plan = planSchema.parse({
  version: 1,
  repo: "owner/demo",
  repositoryId: 12,
  pr: 8,
  actor: "maint",
  branch: "feat/demo",
  base: "main",
  head,
  checks: [{ name: "unit", appId: 15368, repair: { job: "ci.yml:unit", files: ["src/app.ts"] } }],
  verify: ["npm test"],
  collector: "/etc/pulse/collector",
  postMergeChecks: ["unit"],
});
function read(sha: string, failed = false): Snapshot {
  return {
    head: sha,
    target: { baseBranch: "main", baseTipOid: base, baseRefOid: base, headRepo: plan.repo },
    evidence: {
      checks: [
        {
          name: "unit",
          conclusion: failed ? "FAILURE" : "SUCCESS",
          runId: "1",
          event: "pull_request",
          runAttempt: 1,
          checkRunId: "CR_" + sha,
        },
      ],
      approvalIds: [],
      reviewDecision: null,
      required: ["unit"],
      requirements: {
        approvals: { current: 0, requiredCount: 0 },
        conversationsResolved: { resolved: true, unresolvedCount: 0 },
      },
    },
    state: failed ? "failed" : "green",
    reasons: [],
    failedChecks: failed ? ["unit"] : [],
    draft: false,
  };
}
function setup() {
  const state: Journal = { version: 1, identity: "e".repeat(64), head, rounds: 0 };
  const log: Journal[] = [];
  const controller = new AbortController();
  const options: Parameters<typeof follow>[0] = {
    plan,
    method: "squash",
    state,
    signal: controller.signal,
    waitSeconds: 60,
    save: () => log.push(structuredClone(state)),
    assertCurrent: vi.fn(),
  };
  const ops: OperationsForFollow = {
    observe: vi.fn(async () => read(state.head)),
    guard: vi.fn(async () => {}),
    gate: vi.fn(async (s: Snapshot) => ({
      pr: 8,
      head_sha: s.head,
      may_land: true,
      blocked_by: [],
      verdict: "0_HUMAN",
    })),
    readHead: vi.fn(async () => ({ head: next, base })),
    land: vi.fn<OperationsForFollow["land"]>(async (_t, _s, intent) => intent()),
    inspect: vi.fn<OperationsForFollow["inspect"]>(async () => ({
      state: "merged",
      sha: merged,
      detail: "confirmed",
    })),
    postMerge: vi.fn<OperationsForFollow["postMerge"]>(async () => "passed"),
    wait: vi.fn(async () => {
      throw new Error("Unexpected wait");
    }),
    fix: vi.fn<NonNullable<OperationsForFollow["fix"]>>(
      async (_snap, _check, _signal, check, intent) => {
        await check();
        intent(next);
        return next;
      },
    ),
  };
  return { options, ops, state, controller, log, run: () => follow(options, ops) };
}
it("follows a verified repair, gates the accepted commit and confirms the merged SHA", async () => {
  const { ops, state, run, log } = setup();
  ops.observe = vi.fn(async () => read(state.head, state.head === head));
  await expect(run()).resolves.toMatchObject({ status: "merged", head: next, rounds: 1, merged });
  expect(ops.fix).toHaveBeenCalledTimes(1);
  expect(ops.observe).toHaveBeenCalledTimes(4);
  expect(ops.guard).toHaveBeenCalledTimes(4);
  expect(ops.gate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ head: next }),
    expect.any(AbortSignal),
  );
  expect(ops.land).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ head: next, baseSha: base, method: "squash", actor: "maint" }),
    expect.any(AbortSignal),
    expect.any(Function),
  );
  expect(ops.postMerge).toHaveBeenCalledWith(merged, expect.any(AbortSignal));
  expect(log.map((r) => r.pending?.action ?? r.merged?.sha ?? r.head)).toEqual([
    head,
    "push",
    next,
    "merge",
    merged,
  ]);
});
it("does not merge without a separate grant", async () => {
  const { options, ops, run } = setup();
  delete options.method;
  await expect(run()).resolves.toMatchObject({ status: "ready" });
  expect(ops.land).not.toHaveBeenCalled();
});
it.each(["no driver", "budget", "no mapping"])("blocks unauthorized repair: %s", async (reason) => {
  const { ops, options, run, state } = setup();
  ops.observe = async () => read(head, true);
  if (reason === "no driver") delete ops.fix;
  if (reason === "budget") state.rounds = plan.maxRounds;
  if (reason === "no mapping") options.plan = { ...plan, checks: [{ name: "unit", appId: 15368 }] };
  await expect(run()).resolves.toMatchObject({ status: "blocked" });
  if (ops.fix) expect(ops.fix).not.toHaveBeenCalled();
  expect(ops.land).not.toHaveBeenCalled();
});
it.each(["fork", "stack", "draft", "base"])("rejects wrong target %s", async (reason) => {
  const { ops, run } = setup();
  const snap = read(head);
  if (reason === "draft") snap.draft = true;
  if (reason === "base") snap.target!.baseBranch = "other";
  if (reason === "fork") snap.target!.headRepo = "other/demo";
  if (reason === "stack")
    snap.evidence!.requirements!.stack = { number: 1, size: 2, position: 1, baseRefName: "main" };
  ops.observe = async () => snap;
  await expect(run()).rejects.toThrow("Unexpected");
  expect(ops.gate).not.toHaveBeenCalled();
  expect(ops.land).not.toHaveBeenCalled();
});
it("rejects a changed run attempt before publishing", async () => {
  const { ops, state, run } = setup();
  ops.observe = async () => {
    const s = read(head, true);
    if (state.rounds) s.evidence!.checks[0]!.runAttempt = 2;
    return s;
  };
  await expect(run()).rejects.toThrow("evidence changed");
  expect(state.pending).toBeUndefined();
  expect(ops.land).not.toHaveBeenCalled();
});
it("stops if an unrelated commit arrives during the policy check", async () => {
  const { ops, run } = setup();
  vi.mocked(ops.observe).mockResolvedValueOnce(read(head)).mockResolvedValueOnce(read(next));
  await expect(run()).resolves.toMatchObject({ status: "stale" });
  expect(ops.land).not.toHaveBeenCalled();
});
it("gates again after a change of approval identity", async () => {
  const { ops, run } = setup();
  const changed = read(head);
  changed.evidence!.approvalIds = ["A"];
  changed.evidence!.requirements!.approvals.current = 1;
  vi.mocked(ops.observe).mockResolvedValueOnce(read(head)).mockResolvedValue(changed);
  ops.wait = vi.fn(async () => {});
  await expect(run()).resolves.toMatchObject({ status: "merged" });
  expect(ops.gate).toHaveBeenCalledTimes(2);
  expect(ops.land).toHaveBeenCalledTimes(1);
});
it("fails closed on a wrong PR verdict", async () => {
  const { ops, run } = setup();
  vi.mocked(ops.gate).mockResolvedValue({
    pr: 9,
    head_sha: head,
    may_land: true,
    blocked_by: [],
    verdict: "0_HUMAN",
  });
  await expect(run()).resolves.toMatchObject({ status: "blocked" });
  expect(ops.land).not.toHaveBeenCalled();
});
it("stops before a mutation when the plan changes", async () => {
  const { ops, run, options, state } = setup();
  ops.land = async (_t, _s, submit) => {
    vi.mocked(options.assertCurrent).mockImplementation(() => {
      throw new Error("Plan changed");
    });
    submit();
  };
  await expect(run()).rejects.toThrow("Plan changed");
  expect(state.pending).toBeUndefined();
  expect(ops.inspect).not.toHaveBeenCalled();
});
it("reconciles lost push and merge responses without repeating either write", async () => {
  const { ops, run, state } = setup();
  ops.observe = async () => read(state.head, state.head === head);
  vi.mocked(ops.fix!).mockImplementation(async (_s, _c, _stop, check, intent) => {
    await check();
    intent(next);
    throw new Error("lost");
  });
  vi.mocked(ops.land).mockImplementation(async (_t, _s, intent) => {
    intent();
    throw new Error("lost");
  });
  vi.mocked(ops.readHead).mockResolvedValueOnce({ head, base });
  vi.mocked(ops.inspect).mockResolvedValueOnce({ state: "open", detail: "open" });
  ops.wait = vi.fn(async () => {});
  await expect(run()).resolves.toMatchObject({ status: "merged", merged });
  expect(ops.wait).toHaveBeenCalledTimes(2);
  expect(ops.fix).toHaveBeenCalledTimes(1);
  expect(ops.land).toHaveBeenCalledTimes(1);
});
it("never adopts an outside push on restart", async () => {
  const { ops, state, run } = setup();
  state.pending = { action: "push", commit: next };
  ops.readHead = async () => ({ head: merged, base });
  await expect(run()).resolves.toMatchObject({ status: "stale" });
  expect(ops.observe).not.toHaveBeenCalled();
  expect(state.pending.action).toBe("push");
});
it("retains the pending intent after cancellation and resumes read-only", async () => {
  const { ops, options, controller, run, state } = setup();
  vi.mocked(ops.land).mockImplementation(async (_t, _s, intent) => {
    intent();
    controller.abort(new Error("stopped"));
  });
  await expect(run()).rejects.toThrow("stopped");
  expect(state.pending?.action).toBe("merge");
  options.signal = new AbortController().signal;
  delete options.method;
  await expect(run()).resolves.toMatchObject({ status: "merged", merged });
  expect(ops.land).toHaveBeenCalledTimes(1);
});
it("treats queue removal as blocked", async () => {
  const { ops, options, run } = setup();
  options.method = "queue";
  vi.mocked(ops.inspect)
    .mockResolvedValueOnce({ state: "queued", detail: "queued" })
    .mockResolvedValueOnce({ state: "open", detail: "open" });
  ops.wait = async () => {};
  await expect(run()).resolves.toMatchObject({
    status: "blocked",
    detail: "Removed from merge queue",
  });
  expect(ops.land).toHaveBeenCalledTimes(1);
  expect(ops.postMerge).not.toHaveBeenCalled();
});
it("reports a post-merge failure without another landing", async () => {
  const { ops, run, state } = setup();
  state.merged = { sha: merged, baseSha: base, method: "squash" };
  vi.mocked(ops.postMerge).mockResolvedValueOnce("pending").mockResolvedValueOnce("failed");
  ops.wait = async () => {};
  await expect(run()).resolves.toMatchObject({ status: "post_merge_failed", merged });
  expect(ops.land).not.toHaveBeenCalled();
});
it("keeps the budget through repeated failed candidates", async () => {
  const { ops, run, options, state } = setup();
  options.plan = { ...plan, maxRounds: 1 };
  ops.observe = async () => read(state.head, true);
  await expect(run()).resolves.toMatchObject({
    status: "blocked",
    rounds: 1,
    head: next,
    detail: "Repair budget exhausted",
  });
  expect(ops.fix).toHaveBeenCalledTimes(1);
});

it("checks remote ancestry before trusting a saved merge", async () => {
  const { ops, run, state } = setup();
  state.merged = { sha: merged, baseSha: base, method: "squash" };
  vi.mocked(ops.inspect).mockResolvedValue({ state: "changed", detail: "unreachable" });
  await expect(run()).resolves.toMatchObject({ status: "blocked" });
  expect(ops.land).not.toHaveBeenCalled();
  expect(ops.postMerge).not.toHaveBeenCalled();
});

it("waits for the failure to settle without consuming a round", async () => {
  const { ops, run, state } = setup();
  ops.observe = async () => read(state.head, state.head === head);
  vi.mocked(ops.guard).mockRejectedValueOnce(new WorkflowPending());
  ops.wait = vi.fn(async () => {
    expect(state.rounds).toBe(0);
  });
  await expect(run()).resolves.toMatchObject({ status: "merged", rounds: 1 });
  expect(ops.wait).toHaveBeenCalledTimes(1);
  expect(ops.fix).toHaveBeenCalledTimes(1);
});
