// SPDX-License-Identifier: MIT
import { tmpdir } from "node:os";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runProcess } from "../../src/core/executor.js";
import { guard, postMerge, readHead } from "../../src/follow/github.js";
import { planSchema } from "../../src/follow/plan.js";
import type { Snapshot } from "../../src/pr/types.js";

vi.mock("../../src/core/executor.js", () => ({ runProcess: vi.fn() }));
const execute = vi.mocked(runProcess);
const signal = new AbortController().signal;
const head = "a".repeat(40);
const base = "b".repeat(40);
const merged = "c".repeat(40);
const plan = planSchema.parse({
  version: 1,
  repo: "owner/demo",
  repositoryId: 10,
  pr: 42,
  branch: "fix/topic",
  base: "main",
  head,
  actor: "keeper",
  checks: [{ name: "Verify", appId: 15368, repair: { job: "ci.yml:unit", files: ["value.ts"] } }],
  verify: ["npm test"],
  collector: "/opt/test/collector",
  postMergeChecks: ["Verify"],
});
const repo = { id: 10, full_name: "Owner/Demo", default_branch: "main" };
const pull = {
  number: 42,
  state: "open",
  draft: false,
  head: { ref: "fix/topic", sha: head, repo },
  base: { ref: "main", sha: base, repo },
  auto_merge: null,
  labels: [{ name: "bug" }],
};
const check = {
  id: 789,
  node_id: "CR_789",
  head_sha: head,
  name: "Verify",
  status: "completed",
  conclusion: "success",
  app: { id: 15368 },
  check_suite: { id: 456 },
};
const failed = { ...check, conclusion: "failure" };
const workflow = {
  id: 123,
  run_attempt: 2,
  check_suite_id: 456,
  path: ".github/workflows/ci.yml",
  event: "pull_request",
  head_sha: head,
  head_branch: "fix/topic",
  head_repository: repo,
  status: "completed",
  conclusion: "failure",
};
const branch = { protected: false, name: "fix/topic", commit: { sha: head } };
const actor = { data: { viewer: { login: "keeper" } } };
function snapshot(failure = false): Snapshot {
  return {
    head,
    target: { headRepo: plan.repo, baseBranch: plan.base, baseTipOid: base, baseRefOid: base },
    draft: false,
    reasons: [],
    failedChecks: failure ? ["Verify"] : [],
    state: failure ? "failed" : "green",
    evidence: {
      checks: [
        {
          name: "Verify",
          runId: "123",
          runAttempt: 2,
          checkRunId: "CR_789",
          event: "pull_request",
          commitOid: head,
          conclusion: failure ? "FAILURE" : "SUCCESS",
        },
      ],
      required: ["Verify"],
      approvalIds: [],
      reviewDecision: "APPROVED",
    },
  };
}
const runs = (...checks: unknown[]) => ({ total_count: checks.length, check_runs: checks });
function reply(...values: unknown[]) {
  for (const data of values)
    execute.mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify(data),
      stderr: "",
      timedOut: false,
      cancelled: false,
    });
}
const repair = () => guard(plan, snapshot(true), signal, "Verify");
beforeEach(() => vi.resetAllMocks());

describe("pull request ownership", () => {
  it("reads the current pair of commits for push reconciliation", async () => {
    reply({ ...pull, head: { ...pull.head, sha: merged } });
    await expect(readHead(plan, signal)).resolves.toEqual({ head: merged, base });
  });
  it.each([
    { state: "closed" },
    { draft: true },
    { number: 43 },
    { auto_merge: { merge_method: "squash" } },
    { head: { ...pull.head, ref: "other" } },
    { base: { ...pull.base, ref: "other" } },
    { head: { ...pull.head, repo: { ...repo, id: 11 } } },
    { head: { ...pull.head, repo: { ...repo, full_name: "fork/demo" } } },
    { base: { ...pull.base, repo: { ...repo, id: 11 } } },
    { head: { ...pull.head, repo: { ...repo, default_branch: plan.branch } } },
    { labels: [{ name: "pulse-steward-working" }] },
    { labels: [{ name: "pulse-steward-watching" }] },
    { labels: [{ name: "Pulse-Follow-Stop" }] },
  ])("refuses a changed or unavailable target %#", async (change) => {
    reply({ ...pull, ...change });
    await expect(readHead(plan, signal)).rejects.toThrow();
  });
});

describe("follow guard", () => {
  it("checks the exact failed attempt, branch, viewer and fresh PR via github.com", async () => {
    reply(runs(failed), workflow, branch, actor, pull);
    await repair();
    expect(execute.mock.calls.map(([binary, args]) => [binary, ...args])).toEqual(
      [
        [`repos/owner/demo/commits/${head}/check-runs?filter=latest&per_page=100`],
        ["repos/owner/demo/actions/runs/123"],
        ["repos/owner/demo/branches/fix%2Ftopic"],
        ["graphql", "-f", "query=query { viewer { login } }"],
        ["repos/owner/demo/pulls/42"],
      ].map((args) => ["gh", "api", "--hostname", "github.com", ...args]),
    );
    for (const [, , options] of execute.mock.calls) {
      expect(options.cwd).toBe(tmpdir());
      expect(options.signal).toBe(signal);
      expect(options.env?.GH_PROMPT_DISABLED).toBe("1");
    }
  });
  it.each([
    { id: 124 },
    { run_attempt: 3 },
    { check_suite_id: 457 },
    { check_suite_id: undefined },
    { path: ".github/workflows/other.yml" },
    { event: "pull_request_target" },
    { head_sha: merged },
    { head_branch: "other" },
    { head_repository: { ...repo, id: 11 } },
    { status: "in_progress" },
    { conclusion: "cancelled" },
  ])("rejects changed workflow identity or outcome %#", async (change) => {
    reply(runs(failed), { ...workflow, ...change }, branch, actor, pull);
    await expect(repair()).rejects.toThrow();
  });
  it.each([
    [{ ...branch, protected: true }, actor],
    [{ ...branch, name: "other" }, actor],
    [{ ...branch, commit: { sha: merged } }, actor],
    [branch, { data: { viewer: { login: "someone-else" } } }],
    [branch, { ...actor, errors: [{ message: "partial" }] }],
  ])("rejects an unsafe branch or unverified actor %#", async (ref, viewer) => {
    reply(runs(failed), workflow, ref, viewer, pull);
    await expect(repair()).rejects.toThrow();
  });
  it("refuses a failed check without its suite identity", async () => {
    reply(runs({ ...failed, check_suite: undefined }), workflow, branch, actor, pull);
    await expect(repair()).rejects.toThrow();
  });
  it("never looks up a workflow if the observed attempt is missing", async () => {
    const input = snapshot(true);
    reply(runs(failed));
    delete input.evidence!.checks[0]!.runAttempt;
    await expect(guard(plan, input, signal, "Verify")).rejects.toThrow(/identity/);
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it("accepts a complete green set at the observed head and base", async () => {
    reply(runs(check), pull);
    await guard(plan, snapshot(), signal);
    expect(execute).toHaveBeenCalledTimes(2);
  });
  it.each([{ head: { ...pull.head, sha: merged } }, { base: { ...pull.base, sha: merged } }])(
    "rechecks the candidate after check collection %#",
    async (change) => {
      reply(runs(check), { ...pull, ...change });
      await expect(guard(plan, snapshot(), signal)).rejects.toThrow("Head or base changed");
    },
  );
  it.each([
    runs(),
    runs(check, check),
    runs({ ...check, node_id: "CR_790" }),
    runs({ ...check, app: { id: 42 } }),
    runs({ ...check, head_sha: merged }),
    runs({ ...check, status: "queued", conclusion: null }),
    runs({ ...check, conclusion: "skipped" }),
    runs({ ...check, conclusion: "cancelled" }),
    runs(check, { ...failed, name: "Other", id: 790, node_id: "CR_790" }),
    { ...runs(check), total_count: 101 },
  ])("rejects incomplete, stale or nonpassing checks %#", async (result) => {
    reply(result, pull);
    await expect(guard(plan, snapshot(), signal)).rejects.toThrow();
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it("refuses new required checks without a trusted mapping", async () => {
    const input = snapshot();
    input.evidence!.required.push("Added");
    reply(runs(check));
    await expect(guard(plan, input, signal)).rejects.toThrow(/Added/);
  });
  it("rejects a timed out fetch even with valid output", async () => {
    execute.mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify(pull),
      stderr: "",
      timedOut: true,
      cancelled: false,
    });
    await expect(readHead(plan, signal)).rejects.toThrow("timed out");
  });
});

describe("post-merge verification", () => {
  const completed = { ...check, head_sha: merged };
  const targetRun = {
    ...workflow,
    head_sha: merged,
    head_branch: "main",
    event: "push",
    conclusion: "success",
  };
  const pushed = { total_count: 1, workflow_runs: [targetRun] };
  const queueCheck = { ...completed, check_suite: { id: 999 } };
  it("waits for a target push even if the queue has already passed the exact SHA", async () => {
    reply(runs(queueCheck), { total_count: 0, workflow_runs: [] });
    await expect(postMerge(plan, merged, signal)).resolves.toBe("pending");
  });
  it("excludes merge-group checks before detecting duplicate names", async () => {
    reply(runs(queueCheck, completed), pushed);
    await expect(postMerge(plan, merged, signal)).resolves.toBe("passed");
  });
  it.each([
    { event: "merge_group" },
    { head_branch: "release" },
    { head_repository: { id: 22 } },
    { head_sha: head },
    { check_suite_id: 888 },
  ])("never credits a push with the wrong target %#", async (change) => {
    reply(runs(completed), { total_count: 1, workflow_runs: [{ ...targetRun, ...change }] });
    await expect(postMerge(plan, merged, signal)).resolves.toBe("pending");
  });
  it("rejects a partial list of push workflows", async () => {
    reply(runs(completed), { ...pushed, total_count: 101 });
    await expect(postMerge(plan, merged, signal)).rejects.toThrow("Incomplete");
  });

  it("rejects an unmapped post-merge check before following the PR", () => {
    expect(planSchema.safeParse({ ...plan, postMergeChecks: ["Unknown"] }).success).toBe(false);
  });
  it("skips the API when no checks were requested", async () => {
    await expect(postMerge({ ...plan, postMergeChecks: [] }, merged, signal)).resolves.toBe(
      "not_requested",
    );
    expect(execute).not.toHaveBeenCalled();
  });
  it.each([
    [runs(), "pending"],
    [runs({ ...completed, status: "in_progress", conclusion: null }), "pending"],
    [runs(completed), "passed"],
    [runs(completed, completed), "failed"],
    [runs({ ...completed, app: { id: 42 } }), "failed"],
    [runs({ ...completed, conclusion: "cancelled" }), "failed"],
    [runs({ ...completed, conclusion: "skipped" }), "failed"],
  ] as const)("uses the merged commit and pinned app %#", async (result, status) => {
    reply(result, pushed);
    await expect(postMerge(plan, merged, signal)).resolves.toBe(status);
    expect(execute.mock.calls[0]![1][3]).toBe(
      `repos/owner/demo/commits/${merged}/check-runs?filter=latest&per_page=100`,
    );
  });
  it("never substitutes checks from the pull request head", async () => {
    reply(runs(check));
    await expect(postMerge(plan, merged, signal)).rejects.toThrow("stale commit");
  });
});

it("waits only for a live attempt with matching identity", async () => {
  const running = { ...workflow, status: "in_progress", conclusion: null };
  reply(runs(failed), running, branch, actor, pull);
  await expect(repair()).rejects.toThrow("Waiting for failed workflow");
  reply(runs(failed), { ...running, run_attempt: 51 }, branch, actor, pull);
  await expect(repair()).rejects.toThrow("Changed actor");
});
