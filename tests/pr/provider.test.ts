import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { capture } from "../../src/pr/process.js";
import { ProviderRetry, isValidGitHubRepo, observe } from "../../src/pr/provider.js";

vi.mock("../../src/pr/process.js", () => ({
  capture: vi.fn(),
  shepherd: "vendor/pr-shepherd/bin/index.mjs",
  shepherdWorker: resolve("src/pr/shepherd-worker.ts"),
}));

const signal = new AbortController().signal;
const ref = "Owner/example";
const head = "a".repeat(40);
const success = { name: "unit", conclusion: "SUCCESS" };
const requirements = {
  approvals: { current: 1, requiredCount: 1 },
  conversationsResolved: { required: true, resolved: true, unresolvedCount: 0 },
  requiredStatusChecks: { contexts: ["unit"] },
};
const ready = {
  repo: ref.toLowerCase(),
  pr: 5,
  headSha: head,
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
  it("uses only the read-only API and forwards cancellation and pinned GH_HOST", async () => {
    expect(await read()).toEqual({
      head,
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
  it("only starts a configured ready countdown with complete evidence", async () => {
    const countdown = { action: "ready", remainingSeconds: 125 };
    expect(await read(countdown)).toMatchObject({ state: "green", readyDelayMs: 125000 });
    expect((await read({ ...countdown, isDraft: true })).state).toBe("blocked");
    expect((await read({ ...countdown, checks: [] })).state).toBe("blocked");
  });
  it("surfaces only identifiers for review work", async () => {
    const result = await read({
      action: "triage",
      triage: { threads: [{ id: "PRRT_123", body: "private comment" }] },
    });
    expect(result.state).toBe("blocked");
    expect(result.reasons.join()).toContain("PRRT_123");
    expect(JSON.stringify(result)).not.toContain("private comment");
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
      checks: [{ name: padded, conclusion: "SUCCESS" }],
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
it.each(["clean", "stale", "skipped", "neutral", "filtered", "review", "duplicate"])(
  "reads %s evidence from the real Shepherd API offline",
  async (scenario) => {
    const fixturesUrl = pathToFileURL(
      resolve("vendor/pr-shepherd/test-helpers/github/batch-fixtures.mts"),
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
      headRefOid:oid,
      baseRef:{rules:{pageInfo:{hasNextPage:false},nodes:[]}},
      commits:{totalCount:1,nodes:[{commit}]},
    });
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
    if(scenario==="review") pr.reviewThreads.nodes.push({
      id:"PRRT_123",isResolved:false,isOutdated:true,viewerCanResolve:true,comments:{
        nodes:[{id:"PRRC_1",isMinimized:false,author:{login:"reviewer"},body:"private",path:"src/file",line:3,createdAt:"2024-01-01T00:00:00Z"}]
      }
    });
    globalThis.fetch = async (url,init)=>{
      const path = new URL(url).pathname;
      if(path==="/graphql" && !/^\s*mutation\b/.test(JSON.parse(init.body).query))return Response.json(makeResponse(pr,"me"));
      if ((init.method??"GET")!=="GET") process.exit(99);
      if(path==="/repos/owner/repo/pulls/42")return Response.json({state:"open",draft:false,mergeable:true,mergeable_state:"clean",number:42,head:{sha:oid}});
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
    if (scenario === "stale") await expect(observed).rejects.toThrow();
    else {
      const result = await observed;
      expect(result.state).toBe(scenario === "clean" ? "green" : "blocked");
      if (scenario === "review") expect(result.reasons.join()).toContain("PRRT_123");
    }
  },
);
