// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runProcess } from "../../src/core/executor.js";
import { inspectLanding, land, type LandingTarget } from "../../src/follow/landing.js";

vi.mock("../../src/core/executor.js", () => ({ runProcess: vi.fn() }));
const execute = vi.mocked(runProcess);
const target: LandingTarget = {
  repo: "owner/repo",
  actor: "operator",
  repositoryId: 123,
  checks: [{ name: "Verify", appId: 42 }],
  pr: 3,
  base: "main",
  branch: "fix",
  baseSha: "a".repeat(40),
  head: "b".repeat(40),
  method: "squash",
  requiredChecks: ["Verify"],
  observed: [{ name: "Verify", id: "CR_1" }],
};
const result = (data: unknown) => ({
  exitCode: 0,
  stdout: JSON.stringify(data),
  stderr: "",
  timedOut: false,
  cancelled: false,
});
const signal = new AbortController().signal;
const before = vi.fn();
const oid = "c".repeat(40);
const tip = "d".repeat(40);
const classic = {
  requiresStatusChecks: true,
  requiresStrictStatusChecks: true,
  requiredStatusChecks: [{ context: "Verify", app: { databaseId: 42 } }],
};
const rules = { pageInfo: { hasNextPage: false }, nodes: [] };
const baseRef = { target: { oid: target.baseSha }, branchProtectionRule: classic, rules };
const success = {
  id: "CR_1",
  checkSuite: { app: { databaseId: 42 } },
  __typename: "CheckRun",
  name: "Verify",
  status: "COMPLETED",
  conclusion: "SUCCESS",
};
const checks = (nodes: unknown[], hasNextPage = false) => ({
  nodes: [
    {
      commit: {
        oid: target.head,
        statusCheckRollup: { state: "SUCCESS", contexts: { nodes, pageInfo: { hasNextPage } } },
      },
    },
  ],
});
const queue = {
  isMergeQueueEnabled: true,
  mergeQueue: { configuration: { mergingStrategy: "ALLGREEN" } },
};
const merged = {
  state: "MERGED",
  merged: true,
  mergeCommit: { oid },
  baseRef: { target: { oid: tip } },
};
function fixture(changes: Record<string, unknown> = {}, repo: Record<string, unknown> = {}) {
  return {
    data: {
      viewer: { login: "operator" },
      repository: {
        databaseId: 123,
        nameWithOwner: target.repo,
        mergeCommitAllowed: true,
        rebaseMergeAllowed: true,
        squashMergeAllowed: true,
        pullRequest: {
          id: "PR_3",
          number: target.pr,
          headRefOid: target.head,
          headRefName: target.branch,
          headRepository: { nameWithOwner: target.repo },
          baseRefName: target.base,
          baseRefOid: target.baseSha,
          baseRef,
          merged: false,
          state: "OPEN",
          mergeCommit: null,
          isDraft: false,
          mergeStateStatus: "CLEAN",
          mergeable: "MERGEABLE",
          reviewDecision: "APPROVED",
          isInMergeQueue: false,
          autoMergeRequest: null,
          viewerCanMergeAsAdmin: false,
          isMergeQueueEnabled: false,
          mergeQueue: null,
          labels: { pageInfo: { hasNextPage: false }, nodes: [] },
          stack: null,
          commits: checks([success]),
          ...changes,
        },
        ...repo,
      },
    },
  };
}
function reply(data: unknown) {
  execute.mockResolvedValueOnce(result(data));
}
const submit = (method = target.method) => land({ ...target, method }, signal, before);
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("GH_HOST", "github.com");
});
afterEach(() => vi.unstubAllEnvs());
describe("landing submission", () => {
  it.each(["squash", "merge", "rebase"] as const)(
    "journals before one pinned %s request",
    async (method) => {
      reply(fixture());
      execute.mockImplementationOnce(async () => {
        expect(before).toHaveBeenCalledTimes(1);
        return result({
          data: { mergePullRequest: { pullRequest: { id: "PR_3", merged: true } } },
        });
      });
      await submit(method);
      expect(execute).toHaveBeenCalledTimes(2);
      const [, args, options] = execute.mock.calls[1]!;
      expect(args).toContain("github.com");
      const request = JSON.parse(options.stdin!);
      expect(request.query).toContain("mergePullRequest");
      expect(request.variables.input).toEqual({
        pullRequestId: "PR_3",
        expectedHeadOid: target.head,
        mergeMethod: method.toUpperCase(),
      });
    },
  );
  it("submits one queue request with an exact head and no direct merge fallback", async () => {
    reply(
      fixture({
        ...queue,
        baseRef: {
          ...baseRef,
          branchProtectionRule: null,
          rules: {
            ...rules,
            nodes: [
              {
                type: "REQUIRED_STATUS_CHECKS",
                parameters: {
                  strictRequiredStatusChecksPolicy: false,
                  requiredStatusChecks: [{ context: "Verify", integrationId: 42 }],
                },
              },
            ],
          },
        },
      }),
    );
    reply({ data: { enqueuePullRequest: { mergeQueueEntry: { id: "Q_1" } } } });
    await submit("queue");
    expect(before).toHaveBeenCalledTimes(1);
    const request = JSON.parse(execute.mock.calls[1]![2].stdin!);
    expect(request.query).toContain("enqueuePullRequest");
    expect(request.variables.input).toEqual({
      pullRequestId: "PR_3",
      expectedHeadOid: target.head,
    });
  });
  describe.each(["squash", "queue"] as const)("%s source protection", (method) => {
    it.each(["classic", "ruleset"])(
      "rejects a successful job when %s allows any App",
      async (source) => {
        const unpinned =
          source === "classic"
            ? {
                branchProtectionRule: {
                  ...classic,
                  requiredStatusChecks: [{ context: "Verify", app: null }],
                },
              }
            : {
                branchProtectionRule: null,
                rules: {
                  ...rules,
                  nodes: [
                    {
                      type: "REQUIRED_STATUS_CHECKS",
                      parameters: {
                        strictRequiredStatusChecksPolicy: true,
                        requiredStatusChecks: [{ context: "Verify", integrationId: null }],
                      },
                    },
                  ],
                },
              };
        reply(
          fixture({
            ...(method === "queue" && queue),
            baseRef: { ...baseRef, ...unpinned },
          }),
        );
        reply({
          data:
            method === "queue"
              ? { enqueuePullRequest: { mergeQueueEntry: { id: "Q_1" } } }
              : { mergePullRequest: { pullRequest: { id: "PR_3", merged: true } } },
        });
        await expect(submit(method)).rejects.toThrow("Required check or GitHub App changed");
        expect(before).not.toHaveBeenCalled();
        expect(execute).toHaveBeenCalledTimes(1);
      },
    );
  });
  it.each([
    { commits: checks([{ ...success, checkSuite: { app: { databaseId: 99 } } }]) },
    { commits: checks([{ __typename: "StatusContext", context: "Verify", state: "SUCCESS" }]) },
    {
      baseRef: {
        ...baseRef,
        branchProtectionRule: {
          ...classic,
          requiredStatusChecks: [{ context: "Verify", app: { databaseId: 97 } }],
        },
      },
    },
    {
      baseRef: {
        ...baseRef,
        rules: {
          ...rules,
          nodes: [
            {
              type: "REQUIRED_STATUS_CHECKS",
              parameters: {
                strictRequiredStatusChecksPolicy: true,
                requiredStatusChecks: [{ context: "Verify", integrationId: 97 }],
              },
            },
          ],
        },
      },
    },
    { headRefName: "other" },
    { headRefOid: oid },
    { headRepository: { nameWithOwner: "other/repo" } },
    { baseRefName: "release" },
    { baseRef: { ...baseRef, target: { oid: tip } } },
    { baseRefOid: tip },
    { isDraft: true },
    { state: "CLOSED" },
    { reviewDecision: "CHANGES_REQUESTED" },
    { viewerCanMergeAsAdmin: true },
    { mergeable: "UNKNOWN" },
    { mergeStateStatus: "BLOCKED" },
    { stack: { id: "stack" } },
    { isInMergeQueue: true },
    { autoMergeRequest: { enabledAt: "now" } },
    queue,
    { baseRef: { ...baseRef, branchProtectionRule: null } },
    {
      baseRef: {
        ...baseRef,
        branchProtectionRule: { ...classic, requiresStrictStatusChecks: false },
      },
    },
    {
      baseRef: {
        ...baseRef,
        branchProtectionRule: {
          ...classic,
          requiredStatusChecks: [{ context: "Other", app: null }],
        },
      },
    },
    { baseRef: { ...baseRef, rules: { ...rules, pageInfo: { hasNextPage: true } } } },
    { labels: { pageInfo: { hasNextPage: false }, nodes: [{ name: "pulse-follow-stop" }] } },
    { labels: { pageInfo: { hasNextPage: true }, nodes: [] } },
    { commits: checks([{ ...success, id: "CR_replaced" }]) },
    { commits: checks([{ ...success, conclusion: "SKIPPED" }]) },
    { commits: checks([success, success]) },
    { commits: checks([success], true) },
    { commits: checks([]) },
    {
      commits: checks([
        success,
        { __typename: "StatusContext", context: "optional", state: "FAILURE" },
      ]),
    },
  ])("refuses changed, unsafe or incomplete preflight %#", async (changes) => {
    reply(fixture(changes));
    await expect(submit()).rejects.toThrow();
    expect(before).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it("rejects a queue that permits failing PRs", async () => {
    reply(fixture({ ...queue, mergeQueue: { configuration: { mergingStrategy: "HEADGREEN" } } }));
    await expect(submit("queue")).rejects.toThrow();
    expect(before).not.toHaveBeenCalled();
  });
  it("honors disabled repository merge methods and partial GraphQL failures", async () => {
    reply(fixture({}, { squashMergeAllowed: false }));
    reply({ ...fixture(), errors: [{ message: "partial" }] });
    await expect(submit()).rejects.toThrow();
    await expect(submit()).rejects.toThrow();
    expect(before).not.toHaveBeenCalled();
  });
  it("refuses a different authenticated user or repository ID", async () => {
    reply({ ...fixture(), data: { ...fixture().data, viewer: { login: "someone-else" } } });
    reply(fixture({}, { databaseId: 567 }));
    await expect(submit()).rejects.toThrow();
    await expect(submit()).rejects.toThrow();
    expect(before).not.toHaveBeenCalled();
  });
  it("refuses invalid targets and alternate hosts before any request", async () => {
    await expect(land({ ...target, head: "unknown" }, signal, before)).rejects.toThrow();
    await expect(land({ ...target, requiredChecks: [] }, signal, before)).rejects.toThrow();
    vi.stubEnv("GH_HOST", "elsewhere.test");
    await expect(submit()).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });
  it("does not send on a journal failure", async () => {
    reply(fixture());
    before.mockImplementationOnce(() => {
      throw Error("no lock");
    });
    await expect(submit()).rejects.toThrow("no lock");
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it("never replays after a timeout", async () => {
    reply(fixture());
    execute.mockResolvedValueOnce({ ...result(null), timedOut: true, exitCode: 124 });
    await expect(submit()).rejects.toThrow();
    expect(before).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(2);
  });
});
describe("landing reconciliation", () => {
  it.each([
    [{}, "open"],
    [{ isInMergeQueue: true }, "queued"],
    [{ autoMergeRequest: { enabledAt: "now" } }, "queued"],
    [{ state: "CLOSED" }, "closed"],
    [{ headRefOid: oid }, "changed"],
    [{ baseRef: { target: { oid: tip } } }, "changed"],
    [{ ...merged, mergeCommit: null }, "blocked"],
    [{ ...merged, headRefOid: tip }, "changed"],
  ] as const)("inspects without writes %#", async (data, state) => {
    reply(fixture(data));
    expect((await inspectLanding(target, signal)).state).toBe(state);
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it("accepts a merge at the branch tip", async () => {
    reply(fixture({ ...merged, baseRef: { target: { oid } } }));
    expect(await inspectLanding(target, signal)).toMatchObject({ state: "merged", sha: oid });
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it("confirms the merged commit is reachable when the base has advanced", async () => {
    reply(fixture(merged));
    reply({ status: "ahead", base_commit: { sha: oid }, merge_base_commit: { sha: oid } });
    expect(await inspectLanding(target, signal)).toMatchObject({ state: "merged", sha: oid });
    expect(execute.mock.calls[1]![1].join(" ")).toContain("compare/" + oid + "..." + tip);
  });
  it("blocks a reported merge that is absent on the target branch", async () => {
    reply(fixture(merged));
    reply({
      status: "diverged",
      base_commit: { sha: oid },
      merge_base_commit: { sha: target.baseSha },
    });
    expect((await inspectLanding(target, signal)).state).toBe("blocked");
  });
});
