import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPulseMcpServer, shutdownPulseMcpServer } from "../../src/commands/mcp.js";
import { capture } from "../../src/pr/process.js";
import { ProviderRetry, isValidGitHubRepo, observe } from "../../src/pr/provider.js";
import { steward } from "../../src/pr/steward.js";

vi.mock("../../src/pr/process.js", () => ({
  capture: vi.fn(),
  shepherdWorker: resolve("src/pr/shepherd-worker.ts"),
}));

const signal = new AbortController().signal;
const ref = "Owner/example";
const head = "a".repeat(40);
const success = {
  name: "unit",
  conclusion: "SUCCESS",
  runId: "123",
  checkRunId: "CR_1",
  event: "pull_request",
};
const candidate = {
  baseRefOid: "b".repeat(40),
  baseTipOid: "c".repeat(40),
  headRepoWithOwner: ref.toLowerCase(),
  approvalIds: ["PRR_1"],
};
const requirements = {
  approvals: { current: 1, requiredCount: 1 },
  conversationsResolved: { required: true, resolved: true, unresolvedCount: 0 },
  requiredStatusChecks: { contexts: ["unit"] },
};
const ready = {
  repo: ref.toLowerCase(),
  pr: 5,
  headSha: head,
  baseBranch: "main",
  observation: candidate,
  state: "OPEN",
  isDraft: false,
  mergeStatus: "CLEAN",
  mergeStateStatus: "CLEAN",
  reviewDecision: "APPROVED",
  status: "READY",
  action: "cancel",
  reason: "ready-delay-elapsed",
  blockingBotReviewInProgress: false,
  branchProtection: null,
  mergeRequirements: requirements,
  summary: { passing: 1, queued: 0, inProgress: 0 },
  checks: [success],
  inProgressChecks: [],
};

function read(patch: Record<string, unknown> = {}) {
  vi.mocked(capture).mockResolvedValueOnce(JSON.stringify({ ...ready, ...patch }));
  return observe(ref, 5, signal);
}

describe("Shepherd snapshots", () => {
  beforeEach(() => vi.resetAllMocks());
  it("applies head and check requirements through the read-only MCP tool", async () => {
    const server = createPulseMcpServer();
    const client = new Client({ name: "pulse-monitor", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const status = (expected_head: string, required_checks: string[]) =>
        client.callTool({
          name: "pulse_pr_status",
          arguments: { repository: ref, pr: 5, expected_head, required_checks },
        });
      expect((await status("abc", [])).isError).toBe(true);
      expect(capture).not.toHaveBeenCalled();
      vi.mocked(capture).mockResolvedValue(JSON.stringify(ready));
      expect((await status("d".repeat(40), ["unit"])).structuredContent).toMatchObject({
        status: "stale",
        snapshot: { head },
      });
      expect((await status(head, ["unit", "lint"])).structuredContent).toMatchObject({
        status: "pending",
        snapshot: { evidence: { required: ["lint", "unit"] } },
      });
      expect((await status(head, ["unit"])).structuredContent).toMatchObject({
        status: "gate_required",
      });
      expect(capture).toHaveBeenCalledTimes(3);
    } finally {
      await client.close();
      await shutdownPulseMcpServer(server);
    }
  });
  it("pins the GitHub host and confirms MCP gate evidence under the allowed root", async () => {
    const root = mkdtempSync(join(tmpdir(), "pulse-mcp-gate-"));
    const server = createPulseMcpServer({ allowedRoots: [root] });
    const client = new Client({ name: "pulse-monitor", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    try {
      const input = JSON.parse(readFileSync("examples/gate-input.example.json", "utf8"));
      const gatePath = join(root, "gate.json");
      for (const item of Object.values(input.signals) as { sha: string }[]) item.sha = head;
      writeFileSync(gatePath, JSON.stringify({ ...input, head_sha: head, repo: ref, pr: 5 }));
      writeFileSync(
        join(root, "gh"),
        `#!/bin/sh
test "$GH_REPO" = "github.com/${ref}" && test "$1 $2 $3" = "pr view 5" || exit 99
printf '{"isDraft":false,"headRefOid":"${head}","reviews":[]}'
`,
        { mode: 0o700 },
      );
      vi.stubEnv("PATH", root);
      await Promise.all([server.connect(st), client.connect(ct)]);
      const call = (gate_path: string) =>
        client.callTool({
          name: "pulse_pr_status",
          arguments: {
            repository: ref,
            pr: 5,
            gate_path,
            required_checks: ["unit"],
            expected_head: head,
          },
        });
      expect((await call(resolve("package.json"))).isError).toBe(true);
      expect(capture).not.toHaveBeenCalled();
      for (const changed of [false, true]) {
        vi.stubEnv("GH_HOST", "github.com");
        vi.mocked(capture)
          .mockImplementationOnce(async () => {
            vi.stubEnv("GH_HOST", "other.example.com");
            return JSON.stringify(ready);
          })
          .mockResolvedValueOnce(
            JSON.stringify(
              changed ? { ...ready, checks: [{ ...success, checkRunId: "CR_2" }] } : ready,
            ),
          );
        const response = await call(gatePath);
        expect(response.structuredContent).toMatchObject({
          status: changed ? "changed" : "ready",
          repo: ref,
          pr: 5,
          snapshot: { head },
        });
        expect(response.isError).toBe(changed);
        if (!changed)
          expect(response.structuredContent).toMatchObject({
            gate: { verified_pr: true, may_land: true },
          });
      }
      expect(vi.mocked(capture).mock.calls.map((call) => call[3]?.GH_HOST)).toEqual(
        Array(4).fill("github.com"),
      );
    } finally {
      vi.unstubAllEnvs();
      await client.close();
      await shutdownPulseMcpServer(server);
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("uses only the read-only API and forwards cancellation and pinned GH_HOST", async () => {
    expect(await read()).toEqual({
      head,
      target: {
        baseBranch: "main",
        baseRefOid: candidate.baseRefOid,
        baseTipOid: candidate.baseTipOid,
        headRepo: ref.toLowerCase(),
      },
      evidence: {
        checks: [success],
        required: ["unit"],
        approvalIds: ["PRR_1"],
        requirements,
        reviewDecision: "APPROVED",
      },
      state: "green",
      reasons: [],
      failedChecks: [],
      draft: false,
    });
    const [binary, args, forwarded, env] = vi.mocked(capture).mock.calls[0] ?? [];
    expect(binary).toBe("node");
    expect(forwarded).toBe(signal);
    const workerArg = args?.[0] ?? "";
    expect(workerArg).toContain("shepherd-worker");
    expect(args?.at(-1)).toBe("Owner/example#5");
    expect(env?.GH_HOST).toBe("github.com");
    expect(env?.GH_PROMPT_DISABLED).toBe("1");
    const workerSource = readFileSync(workerArg, "utf8");
    expect(workerSource).toContain(".status(");
    expect(workerSource).not.toContain(".iterate(");
  });
  it.each([
    { repo: "x/y" },
    { pr: 2 },
    { headSha: "abcd" },
    { headSha: undefined },
    { status: "bogus" },
    { checks: null },
    { checks: [{ ...success, conclusion: "garbage" }] },
    { summary: { passing: -1 } },
    { reviewDecision: undefined },
  ])("rejects untrusted identity or malformed provider data %o", async (patch) => {
    await expect(read(patch)).rejects.toThrow();
  });
  it.each([
    { state: "CLOSED" },
    { state: "MERGED" },
    { isDraft: true },
    { reviewDecision: "CHANGES_REQUESTED" },
    { reviewDecision: "REVIEW_REQUIRED" },
    { mergeStatus: "CONFLICTS" },
    { status: "UNRESOLVED_COMMENTS" },
    { mergeStateStatus: "BLOCKED" },
    { mergeStatus: "UNSTABLE" },
    { action: "escalate" },
    { transportUnavailable: [{ field: "branchRules" }] },
    { mergeRequirements: undefined },
    { mergeRequirements: { ...requirements, approvals: { current: 0, requiredCount: 1 } } },
    {
      mergeRequirements: {
        ...requirements,
        conversationsResolved: { required: false, resolved: false, unresolvedCount: 1 },
      },
    },
    { checks: [{ ...success, commitOid: "b".repeat(40) }] },
    { checks: [{ ...success, scope: "merge_group" }] },
    { checks: [success, success] },
    { checks: [{ ...success, checkRunId: undefined }] },
    { ignoredNames: ["unit"] },
    { checks: [{ name: "lint", conclusion: "SUCCESS" }] },
    { checks: [{ ...success, conclusion: "SKIPPED" }] },
    { checks: [{ ...success, conclusion: "NEUTRAL" }] },
    { checks: [] },
    { summary: { passing: 0, inProgress: 0, queued: 0 } },
    { fingerprintReused: true },
  ])("does not trust READY alone %o", async (patch) => {
    const result = await read(patch);
    expect(result.state).not.toBe("green");
    expect(result.failedChecks).toEqual([]);
    expect(result.reasons.length).toBeGreaterThan(0);
  });
  it.each([
    { summary: { passing: 1, queued: 1, inProgress: 0 } },
    { inProgressChecks: [{ name: "lint", status: "IN_PROGRESS" }] },
    { status: "UNKNOWN" },
    { status: "PENDING" },
    { unreportedRequiredChecks: ["missing"] },
    { blockingBotReviewInProgress: true },
    { action: "wait" },
  ])("keeps incomplete checks pending %o", async (patch) => {
    expect((await read(patch)).state).toBe("pending");
  });
  it("detects a successful status replacement during the gate on the same head", async () => {
    let reads = 0;
    const result = await steward(
      {
        observe: () =>
          read({
            checks: [
              {
                name: "unit",
                conclusion: "SUCCESS",
                runId: null,
                statusContextId: `SC_${++reads}`,
              },
            ],
          }),
        gate: async () => ({
          pr: 5,
          head_sha: head,
          verdict: "0_HUMAN",
          blocked_by: [],
          may_land: true,
        }),
      },
      0,
      signal,
    );
    expect(result.status).toBe("changed");
  });
  it("detects a change to merge rules even if the same checks still pass", async () => {
    const first = await read();
    const last = await read({
      mergeRequirements: { ...requirements, codeOwnerReview: { required: true } },
    });
    expect(last.state).toBe("green");
    expect(last.evidence).not.toEqual(first.evidence);
  });
  it("only starts a configured ready countdown with complete evidence", async () => {
    const countdown = { action: "ready", remainingSeconds: 125 };
    expect(await read(countdown)).toMatchObject({ state: "green", readyDelayMs: 125000 });
    expect((await read({ ...countdown, isDraft: true })).state).toBe("blocked");
    expect((await read({ ...countdown, checks: [] })).state).toBe("blocked");
  });
  it("surfaces only identifiers for review work", async () => {
    const result = await read({
      action: "triage",
      triage: {
        threads: [{ id: "PRRT_123", body: "private comment" }],
        firstLookComments: [{ id: "IC_123", body: "private minimized" }],
        editedSummaries: [{ id: "PRR_456", body: "private summary" }],
        reviewSummaryIds: ["PRR_789"],
      },
    });
    expect(result.state).toBe("blocked");
    expect(result.reasons.join()).toContain("PRRT_123");
    expect(result.reasons.join()).toContain("firstLookComments IC_123");
    expect(result.reasons.join()).toContain("editedSummaries PRR_456");
    expect(result.reasons.join()).toContain("reviewSummaryIds PRR_789");
    expect(JSON.stringify(result)).not.toContain("private comment");
    expect(JSON.stringify(result)).not.toContain("private minimized");
    expect(JSON.stringify(result)).not.toContain("private summary");

    const escalated = await read({
      action: "escalate",
      escalate: {
        triggers: ["triage-thrash"],
        editedSummaries: [{ id: "PRR_999", body: "private escalated summary" }],
      },
    });
    expect(escalated.state).toBe("blocked");
    expect(escalated.reasons.join()).toContain("editedSummaries PRR_999");
    expect(JSON.stringify(escalated)).not.toContain("private escalated summary");

    const sorted = await read({
      observation: { ...candidate, minimizedCommentIds: ["IC_2", "IC_1"] },
    });
    expect(sorted.state).toBe("green");
    expect(sorted.evidence?.minimizedCommentIds).toEqual(["IC_1", "IC_2"]);

    await expect(
      read({ observation: { ...candidate, minimizedCommentIds: ["bad id with space"] } }),
    ).rejects.toThrow();
  });
  it("offers a current failure for reproduction without passing raw logs", async () => {
    const result = await read({
      action: "triage",
      status: "FAILING",
      mergeStatus: "UNSTABLE",
      summary: { passing: 0, queued: 0, inProgress: 0 },
      checks: [{ name: "unit", runId: "123", conclusion: "FAILURE", logExcerpt: "private" }],
    });
    expect(result.state).toBe("failed");
    expect(result.failedChecks).toEqual(["unit"]);
    expect(JSON.stringify(result)).not.toContain("private");
  });
  it.each(["CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"])(
    "does not turn %s into a code defect",
    async (conclusion) => {
      const result = await read({ status: "FAILING", checks: [{ name: "unit", conclusion }] });
      expect(result.state).toBe("blocked");
      expect(result.failedChecks).toEqual([]);
    },
  );
  it.each([
    { state: "MERGED" },
    { reviewDecision: "CHANGES_REQUESTED", state: "CLOSED" },
    { action: "escalate" },
  ])("never triggers a repair for a terminal or escalated result %o", async (patch) => {
    const result = await read({
      status: "FAILING",
      checks: [{ name: "unit", conclusion: "FAILURE", runId: "1" }],
      ...patch,
    });
    expect(result.state).toBe("blocked");
    expect(result.failedChecks).toEqual([]);
  });
  it.each([
    { observation: undefined },
    { observation: { ...candidate, baseTipOid: undefined } },
    { observation: { ...candidate, approvalIds: [] } },
    { observation: { ...candidate, latestReviewsIncomplete: true } },
    { mergeQueue: { inQueue: true } },
    { mergeRequirements: { ...requirements, mergeQueue: { required: true, inQueue: true } } },
    { mergeQueue: { checksIncomplete: true } },
    { mergeQueue: { headChangeUnknown: true } },
    { baseBehindBy: 1 },
    { trunkBehindBy: 1 },
  ])("withholds readiness for incomplete or stale target evidence %o", async (patch) => {
    expect((await read(patch)).state).toBe("blocked");
  });
  it.each([
    { isDraft: true },
    { action: "cancel" },
    { summary: { passing: 1, queued: 0, inProgress: 0 } },
    { mergeStateStatus: "DIRTY" },
    { mergeQueue: { inQueue: true } },
    { inProgressChecks: [{ name: "unit", status: "IN_PROGRESS" }] },
    { unreportedRequiredChecks: ["unit"] },
  ])("never offers an edit with conflicting failure evidence %o", async (patch) => {
    const result = await read({
      action: "triage",
      status: "FAILING",
      summary: { passing: 0, queued: 0, inProgress: 0 },
      checks: [{ ...success, conclusion: "FAILURE" }],
      ...patch,
    });
    expect(result.state).not.toBe("failed");
    expect(result.failedChecks).toEqual([]);
  });
  it("waits for a newer run of the same job instead of acting on the prior failure", async () => {
    expect(
      await read({
        action: "wait",
        status: "FAILING",
        summary: { passing: 0, queued: 1, inProgress: 0 },
        checks: [{ ...success, conclusion: "FAILURE" }],
        inProgressChecks: [{ name: "unit", status: "QUEUED" }],
      }),
    ).toMatchObject({ state: "pending", failedChecks: [] });
  });
  it("backs off at least one minute on secondary limits with no provider delay", async () => {
    vi.mocked(capture).mockResolvedValueOnce(
      JSON.stringify({ errorCode: 75, rateLimitKind: "secondary" }),
    );
    await expect(observe(ref, 5, signal)).rejects.toMatchObject({ retryAfterMs: 60_000 });
  });
  it("observes both quota reset (including float timestamps) and Retry-After", async () => {
    vi.mocked(capture).mockResolvedValueOnce(
      JSON.stringify({
        errorCode: 75,
        retryAfterSeconds: 90,
        resetAt: Date.now() / 1000 + 120.7,
      }),
    );
    const error = await observe(ref, 5, signal).catch((err) => err);
    expect(error).toBeInstanceOf(ProviderRetry);
    expect(error.retryAfterMs).toBeGreaterThanOrEqual(118000);
  });
  it("does not retry authorization errors or expose their body", async () => {
    vi.mocked(capture).mockResolvedValueOnce(JSON.stringify({ errorCode: 77, body: "private" }));
    await expect(observe(ref, 5, signal)).rejects.toThrow(/authorization/i);
  });
  it("allows dual-trigger filteredNames when check completed or is in progress (R87)", async () => {
    const dualGreen = await read({ filteredNames: ["unit"] });
    expect(dualGreen.state).toBe("green");

    const dualPending = await read({
      status: "IN_PROGRESS",
      action: "wait",
      summary: { passing: 0, queued: 0, inProgress: 1 },
      checks: [],
      inProgressChecks: [{ name: "unit", status: "IN_PROGRESS" }],
      filteredNames: ["unit"],
    });
    expect(dualPending.state).toBe("pending");

    const dualFailed = await read({
      status: "FAILING",
      action: "triage",
      mergeStatus: "UNSTABLE",
      summary: { passing: 0, queued: 0, inProgress: 0 },
      checks: [{ name: "unit", runId: "99", conclusion: "FAILURE" }],
      filteredNames: ["unit"],
    });
    expect(dualFailed.state).toBe("failed");
    expect(dualFailed.failedChecks).toEqual(["unit"]);

    const missingFiltered = await read({
      mergeRequirements: {
        ...requirements,
        requiredStatusChecks: { contexts: ["unit", "integration"] },
      },
      filteredNames: ["integration"],
    });
    expect(missingFiltered.state).toBe("blocked");
  });
  it("rejects dot and dot-dot repository segments via isValidGitHubRepo (R88)", async () => {
    expect(isValidGitHubRepo("owner/repo")).toBe(true);
    expect(isValidGitHubRepo("org/.github")).toBe(true);
    expect(isValidGitHubRepo("owner/.")).toBe(false);
    expect(isValidGitHubRepo("owner/..")).toBe(false);
    expect(isValidGitHubRepo("../repo")).toBe(false);
    expect(isValidGitHubRepo("./repo")).toBe(false);
    expect(isValidGitHubRepo("owner/repo/extra")).toBe(false);

    await expect(observe("owner/..", 5, signal)).rejects.toThrow(/Invalid repository/i);
    await expect(observe("owner/.", 5, signal)).rejects.toThrow(/Invalid repository/i);
    expect(capture).not.toHaveBeenCalled();
  });
  it("accepts GitHub check names with leading/trailing spaces but rejects whitespace-only or control chars (R104)", async () => {
    const padded = " Build / Unit ";
    const ok = await read({
      mergeRequirements: {
        ...requirements,
        requiredStatusChecks: { contexts: [padded] },
      },
      checks: [{ ...success, name: padded }],
    });
    expect(ok.state).toBe("green");

    await expect(read({ checks: [{ name: "   ", conclusion: "SUCCESS" }] })).rejects.toThrow();
    await expect(read({ checks: [{ name: "unit\0", conclusion: "SUCCESS" }] })).rejects.toThrow();
    await expect(read({ checks: [{ name: "unit\n", conclusion: "SUCCESS" }] })).rejects.toThrow();
  });
  it("forwards configured GH_HOST and validates host-qualified repository metadata (EN12)", async () => {
    const prevHost = process.env.GH_HOST;
    process.env.GH_HOST = "ghe.example.com";
    try {
      const ok = await read({ repo: "ghe.example.com/owner/example" });
      expect(ok.state).toBe("green");
      const env = vi.mocked(capture).mock.calls[0]?.[3];
      expect(env?.GH_HOST).toBe("ghe.example.com");

      await expect(read({ repo: "other.example.com/owner/example" })).rejects.toThrow(
        /different repository/i,
      );
    } finally {
      if (prevHost === undefined) Reflect.deleteProperty(process.env, "GH_HOST");
      else process.env.GH_HOST = prevHost;
    }
  });
  it("includes redacted diagnostic details for non-retry/non-auth provider failures (EN8)", async () => {
    vi.mocked(capture).mockResolvedValueOnce(
      JSON.stringify({
        errorCode: 70,
        code: "ECONNRESET",
        message: "upstream failed Bearer secret_tok_123",
      }),
    );
    const err = await observe(ref, 5, signal).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("code 70");
    expect(err.message).toContain("ECONNRESET");
    expect(err.message).not.toContain("secret_tok_123");
  });
});

// Exercise the actual API projection and wire names. The only substitute in
// this process is fetch. Fail on any non-read operation, even if retried.
it.each([
  "clean",
  "status",
  "failure",
  "jobMismatch",
  "resolved",
  "resolvedOutdated",
  "minimized",
  "minimizedComment",
  "visibleComment",
  "stale",
  "skipped",
  "neutral",
  "filtered",
  "review",
  "duplicate",
])("reads %s evidence from the real Shepherd API offline", async (scenario) => {
  const fixturesUrl = pathToFileURL(
    resolve("packages/pr-engine/test-helpers/github/batch-fixtures.mts"),
  ).href;
  const stub = String.raw`
    const scenario = "${scenario}";
    const {makeResponse, makeRawPr} = await import(${JSON.stringify(fixturesUrl)});
    const oid = "a".repeat(40);
    const finished = {status:"COMPLETED",conclusion:"SUCCESS"};
    const check = {__typename:"CheckRun",id:"CR_1",name:"unit",...finished};
    const commit = {
      oid, committedDate:"2024-01-01T00:00:00Z",
      statusCheckRollup:{state:"SUCCESS",contexts:{pageInfo:{hasNextPage:false,endCursor:null},nodes:[check]}},
      checkSuites:{pageInfo:{hasNextPage:false},nodes:[{id:"CS_1",...finished,workflowRun:null}]}
    };
    const pr = makeRawPr({
      headRefOid:oid,baseRefOid:"b".repeat(40),
      baseRef:{target:{oid:"c".repeat(40)},rules:{pageInfo:{hasNextPage:false},nodes:[]}},
      commits:{totalCount:1,nodes:[{commit}]},
    });
    if(scenario==="status") {
      commit.statusCheckRollup.contexts.nodes = [{__typename:"StatusContext",id:"SC_1",context:"unit",state:"SUCCESS"}];
    }
    if(scenario==="minimized") {
      const approval = {id:"PRR_12",author:{login:"reviewer"},state:"APPROVED",body:"",isMinimized:true};
      pr.latestReviews.nodes.push(approval);
      pr.approvedReviews.nodes.push(approval);
    }
    if(scenario==="minimizedComment"||scenario==="visibleComment") {
      pr.comments.nodes.push({
        id:scenario==="minimizedComment"?"IC_min1":"IC_vis1",
        isMinimized:scenario==="minimizedComment",
        viewerCanMinimize:true,
        author:{login:"coderabbitai",__typename:"Bot"},
        body:"private comment body",
        url:"https://github.com/owner/repo/pull/42#issuecomment-1",
        createdAt:"2024-01-01T00:00:00Z"
      });
    }
    if(scenario==="failure"||scenario==="jobMismatch") {
      check.conclusion="FAILURE";
      check.detailsUrl="https://github.com/owner/repo/actions/runs/123/job/456";
      check.checkSuite={workflowRun:{event:"pull_request",workflow:{name:"CI"}}};
      commit.statusCheckRollup.state="FAILURE";
      commit.checkSuites.nodes[0].conclusion="FAILURE";
    }
    if(scenario==="stale") commit.oid = "b".repeat(40);
    if(["skipped","neutral","filtered","duplicate"].includes(scenario)) {
      pr.baseRef.branchProtectionRule = {
        requiresStatusChecks:true,requiredStatusCheckContexts:[scenario==="duplicate"?"unit":"integration"],requiresApprovingReviews:false,requiredApprovingReviewCount:0,requiresConversationResolution:false
      };
      const second = {...check,id:"CR_2",name:scenario==="duplicate"?"unit":"integration"};
      if(scenario==="filtered") second.checkSuite={workflowRun:{event:"push",databaseId:123}};
      else second.conclusion = scenario==="neutral"?"NEUTRAL":"SKIPPED";
      commit.statusCheckRollup.contexts.nodes.push(second);
    }
    if(scenario==="review"||scenario.startsWith("resolved")) pr.reviewThreads.nodes.push({
      id:"PRRT_123",isResolved:scenario.startsWith("resolved"),isOutdated:scenario!=="resolved",viewerCanResolve:true,comments:{
        nodes:[{id:"PRRC_1",isMinimized:false,author:{login:"reviewer"},body:"private",path:"src/file",line:3,createdAt:"2024-01-01T00:00:00Z"}]
      }
    });
    globalThis.fetch = async (url,init)=>{
      const path = new URL(url).pathname;
      if(path==="/graphql") {
        const {query} = JSON.parse(init.body);
        if(/^\s*mutation\b/.test(query)) process.exit(99);
        if(scenario==="status" && /on StatusContext\s*\{(?![^}]*\bid\b)/.test(query)) {
          process.stderr.write("StatusContext selection missing id\n");
          process.exit(98);
        }
        if(scenario==="minimized" && /latestReviews\([^)]*\)\s*\{(?:\s*pageInfo\s*\{[^}]*\})?\s*nodes\s*\{(?![^}]*\bid\b)/.test(query)) {
          process.stderr.write("Latest review selection missing id\n");
          process.exit(97);
        }
        return Response.json(makeResponse(pr,"me"));
      }
      if ((init.method??"GET")!=="GET") process.exit(99);
      if(path==="/repos/owner/repo/pulls/42")return Response.json({state:"open",draft:false,mergeable:true,mergeable_state:"clean",number:42,head:{sha:oid}});
      if(path==="/repos/owner/repo/actions/runs/123/jobs")return Response.json({jobs:[
        {name:"other",run_attempt:1,conclusion:"success"},
        {name:"unit",id:scenario==="jobMismatch"?457:456,run_attempt:2,conclusion:"failure"}
      ]});
      if(path==="/repos/owner/repo/actions/runs")return Response.json({workflow_runs:[]});
      if(path==="/user")return Response.json({login:"me"});
      return Response.json([]);
    };
  `;
  vi.mocked(capture).mockImplementationOnce(async (binary, args) => {
    const preloadDir = mkdtempSync(join(tmpdir(), "pulse-shepherd-preload-"));
    const preloadPath = join(preloadDir, "preload.mjs");
    writeFileSync(preloadPath, stub, "utf8");
    try {
      const result = await promisify(execFile)(binary, ["--import", preloadPath, ...args], {
        timeout: 4000,
        env: {
          PATH: process.env.PATH,
          HOME: resolve("tests/pr"),
          GH_TOKEN: "offline-fixture",
          PR_SHEPHERD_LOG_DISABLED: "1",
        },
      });
      return result.stdout;
    } finally {
      rmSync(preloadDir, { recursive: true, force: true });
    }
  });
  const observed = observe("owner/repo", 42, signal);
  if (scenario === "stale") {
    await expect(observed).rejects.toThrow();
    return;
  }
  const result = await observed;
  if (scenario.startsWith("resolved")) {
    expect(result).toMatchObject({
      state: "green",
      evidence: {
        resolvedThreads: [
          { id: "PRRT_123", isOutdated: scenario === "resolvedOutdated", commentIds: ["PRRC_1"] },
        ],
      },
    });
    expect(JSON.stringify(result)).not.toContain("private");
    return;
  }
  if (scenario === "minimized") {
    expect(result.evidence).toMatchObject({ approvalIds: ["PRR_12"] });
    return;
  }
  if (scenario === "minimizedComment") {
    expect(result).toMatchObject({
      state: "green",
      evidence: { minimizedCommentIds: ["IC_min1"] },
    });
    expect(JSON.stringify(result)).not.toContain("private comment body");
    return;
  }
  if (scenario === "visibleComment") {
    expect(result.state).toBe("blocked");
    expect(result.reasons.join()).toContain("IC_vis1");
    expect(JSON.stringify(result)).not.toContain("private comment body");
    return;
  }
  if (scenario === "jobMismatch") {
    expect(result.evidence?.checks[0]).toMatchObject({ checkRunId: "CR_1" });
    expect(result.evidence?.checks[0]).not.toHaveProperty("runAttempt");
    return;
  }
  if (scenario === "status") {
    expect(result).toMatchObject({
      state: "green",
      evidence: { checks: [{ name: "unit", statusContextId: "SC_1" }] },
    });
    return;
  }
  if (scenario === "failure") {
    expect(result).toMatchObject({
      state: "failed",
      failedChecks: ["unit"],
      evidence: {
        checks: [
          {
            name: "unit",
            checkRunId: "CR_1",
            runId: "123",
            runAttempt: 2,
            event: "pull_request",
          },
        ],
      },
    });
    return;
  }
  expect(result.state).toBe(scenario === "clean" ? "green" : "blocked");
  if (scenario === "review") expect(result.reasons.join()).toContain("PRRT_123");
  if (scenario === "clean")
    expect(result).toMatchObject({
      target: {
        baseBranch: "main",
        baseRefOid: "b".repeat(40),
        baseTipOid: "c".repeat(40),
        headRepo: "owner/repo",
      },
      evidence: { checks: [{ name: "unit", checkRunId: "CR_1" }] },
    });
});
