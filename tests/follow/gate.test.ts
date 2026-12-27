// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectGate } from "../../src/follow/gate.js";
import { loadPlan, planSchema } from "../../src/follow/plan.js";
import type { Snapshot } from "../../src/pr/types.js";

const signal = new AbortController().signal;
const head = "a".repeat(40);
const base = "b".repeat(40);
const snapshot = {
  head,
  target: { headRepo: "owner/demo", baseBranch: "main", baseTipOid: base, baseRefOid: base },
  state: "green",
  draft: false,
  failedChecks: [],
  reasons: [],
  evidence: {
    checks: [
      {
        name: "Verify",
        checkRunId: "CR_789",
        runId: "123",
        runAttempt: 2,
        commitOid: head,
        conclusion: "SUCCESS",
      },
    ],
    required: ["Verify"],
    approvalIds: ["PRR_123"],
    reviewDecision: "APPROVED",
    requirements: {
      approvals: { current: 1, requiredCount: 1 },
      conversationsResolved: { resolved: true, unresolvedCount: 0 },
    },
  },
} satisfies Snapshot;
const context = {
  version: 1,
  repo: "owner/demo",
  repositoryId: 10,
  pr: 42,
  branch: "fix/topic",
  base: "main",
  base_sha: base,
  head_sha: head,
  evidence: snapshot.evidence,
};
const observation = createHash("sha256").update(JSON.stringify(context)).digest("hex");
const pass = { state: "pass", sha: head, source: "policy-check" };
const signals = {
  tests: { ...pass, source: "check-run:789" },
  review: { ...pass, source: "review:123", open_must_fix: 0 },
  security: pass,
  scope: pass,
};
const approval = { human: "reviewer", sha: head };
const gate = {
  repo: "owner/demo",
  pr: 42,
  head_sha: head,
  draft: false,
  policy_files: ["POLICY.md"],
  humans: ["reviewer"],
  tripwire: false,
  floors: ["billing", "user_data", "auth", "credentials", "security", "compliance", "policy"].map(
    (kind) => ({ kind, class: 1, hit: false }),
  ),
  classifiers: {
    risk: { needs_human: true },
    architecture: { needs_human: false },
    decisions: { needs_human: false },
  },
  signals,
  approvals: [approval],
};
const proof = {
  version: 1,
  base_sha: base,
  head_sha: head,
  policy_sha: base,
  observation,
  producer: "trusted-collector",
  gate,
};
const review = { state: "APPROVED", author: { login: "reviewer" }, commit: { oid: head } };
const live = { headRefOid: head, isDraft: false, reviews: [review] };
let root: string;
const file = (name: string) => join(root, name);
function run(input: Snapshot = snapshot, stop = signal) {
  return collectGate(plan(), input, stop);
}
function plan() {
  return planSchema.parse({
    version: 1,
    repo: "owner/demo",
    repositoryId: 10,
    pr: 42,
    branch: "fix/topic",
    base: "main",
    head,
    actor: "keeper",
    checks: [{ name: "Verify", appId: 15368 }],
    collector: file("collector"),
  });
}
function write(name: string, data: unknown) {
  writeFileSync(file(name), JSON.stringify(data), { mode: 0o600 });
}
beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "pulse-follow-gate-"));
  vi.stubEnv("PATH", root);
  vi.stubEnv("GH_TOKEN", "fixture");
  vi.stubEnv("GITHUB_TOKEN", "fixture");
  vi.stubEnv("GH_HOST", "elsewhere.example");
  vi.stubEnv("GH_REPO", "elsewhere.example/other/repo");
  writeFileSync(
    file("collector"),
    `#!/bin/sh
set -e
[ "$#" = 0 ]
[ "$GH_HOST" = github.com ]
[ "$GH_PROMPT_DISABLED" = 1 ]
[ -z "$GH_TOKEN$GITHUB_TOKEN$GH_REPO" ]
/bin/cat > request
/bin/cat proof
`,
    { mode: 0o700 },
  );
  writeFileSync(
    file("gh"),
    `#!/bin/sh
set -e
echo "$@" > gh-call
[ "$*" = "pr view 42 --json headRefOid,isDraft,reviews" ]
[ "$GH_REPO" = "github.com/owner/demo" ]
[ "$GH_HOST" = github.com ]
[ "$GH_PROMPT_DISABLED" = 1 ]
/bin/cat live
`,
    { mode: 0o700 },
  );
  write("proof", proof);
  write("live", live);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("independent collector", () => {
  it("sends a digest of the current observation and verifies approvals against the pinned PR", async () => {
    await expect(run()).resolves.toMatchObject({
      pr: 42,
      head_sha: head,
      may_land: true,
      verdict: "1_HUMAN",
      blocked_by: [],
    });
    expect(readFileSync(file("request"), "utf8")).toBe(
      JSON.stringify({ ...context, observation }) + "\n",
    );
    expect(existsSync(file("gh-call"))).toBe(true);
  });
  it.each([{ target: undefined }, { evidence: undefined }])(
    "stops before collection without candidate identity %#",
    async (change) => {
      await expect(run({ ...snapshot, ...change })).rejects.toThrow("Missing candidate identity");
      expect(existsSync(file("request"))).toBe(false);
    },
  );
  it("rejects a replay after a rerun at the same commit", async () => {
    const rerun = structuredClone(snapshot);
    rerun.evidence.checks[0]!.runAttempt++;
    await expect(run(rerun)).rejects.toThrow(/Stale/);
    expect(existsSync(file("gh-call"))).toBe(false);
  });
  it.each([
    { head_sha: base },
    { base_sha: head },
    { policy_sha: head },
    { observation: "other" },
    { producer: " " },
    { version: 2 },
    { extra: "field" },
    { gate: { ...gate, draft: true } },
    { gate: { ...gate, break_glass: { active: true, declared_by: "reviewer" } } },
    { gate: { ...gate, policy_files: undefined } },
    { gate: { ...gate, signals: { ...signals, tests: { ...pass, source: " " } } } },
    {
      gate: { ...gate, signals: { ...signals, review: { ...signals.review, source: undefined } } },
    },
    { gate: { ...gate, repo: "other/demo" } },
    { gate: { ...gate, pr: 43 } },
    { gate: { ...gate, head_sha: base } },
    { gate: { ...gate, approvals: [{ ...approval, via: "session" }] } },
    { gate: { ...gate, approvals: [{ ...approval, sha: base }] } },
  ])("rejects stale, incomplete or misdirected proof before querying GitHub %#", async (change) => {
    write("proof", { ...proof, ...change });
    await expect(run()).rejects.toThrow();
    expect(existsSync(file("gh-call"))).toBe(false);
  });
  it("ignores valid output from a failed collector", async () => {
    writeFileSync(file("collector"), "#!/bin/sh\n/bin/cat proof\nexit 7\n");
    await expect(run()).rejects.toThrow("collector failed");
    expect(existsSync(file("gh-call"))).toBe(false);
  });
  it("stops on cancellation before starting the collector", async () => {
    await expect(run(snapshot, AbortSignal.abort(new Error("stop")))).rejects.toThrow("stop");
    expect(existsSync(file("request"))).toBe(false);
  });
  it("invalidates a loaded plan when the collector changes", () => {
    write("plan.json", plan());
    const trusted = loadPlan(file("plan.json"));
    trusted.assertCurrent();
    writeFileSync(file("collector"), "#!/bin/sh\nexit 1\n");
    expect(trusted.assertCurrent).toThrow("collector changed");
    expect(loadPlan(file("plan.json")).identity).not.toBe(trusted.identity);
  });
});
describe("live gate", () => {
  it.each([
    [{ reviews: [] }, /approval by reviewer/],
    [{ reviews: [review, { ...review, state: "DISMISSED" }] }, /approval by reviewer/],
    [{ reviews: [{ ...review, commit: { oid: base } }] }, /approval by reviewer/],
    [{ headRefOid: base }, /pr head is/],
  ] as const)("blocks a lost approval or changed PR head %#", async (change, reason) => {
    write("live", { ...live, ...change });
    const verdict = await run();
    expect(verdict.may_land).toBe(false);
    expect(verdict.blocked_by.join()).toMatch(reason);
  });
  it.each([true, undefined])("rejects a draft or missing draft state %#", async (isDraft) => {
    write("live", { ...live, isDraft });
    await expect(run()).rejects.toThrow(/draft/);
  });
  it.each([
    [{ review: undefined }, /review: not_run/],
    [{ review: { ...signals.review, open_must_fix: 1 } }, /must-fix/],
    [{ scope: { ...pass, sha: base } }, /scope: stale/],
    [{ security: { ...pass, state: "fail" } }, /security: fail/],
  ] as const)("does not let passing CI replace independent signals %#", async (change, reason) => {
    write("proof", { ...proof, gate: { ...gate, signals: { ...signals, ...change } } });
    const verdict = await run();
    expect(verdict.may_land).toBe(false);
    expect(verdict.blocked_by.join()).toMatch(reason);
  });
});

it("allows an explicitly inactive exception", async () => {
  write("proof", { ...proof, gate: { ...gate, break_glass: { active: false } } });
  await expect(run()).resolves.toMatchObject({ may_land: true });
});

it.each(["valid", "replaced", "wrong App", "wrong SHA", "partial data"])(
  "checks policy App evidence and prerequisite run identities: %s",
  async (mode) => {
    const config = plan();
    config.collector = { check: "Policy" };
    config.checks.push({ name: "Policy", appId: 72 });
    const input: Snapshot = structuredClone(snapshot);
    input.evidence!.checks.push({ name: "Policy", checkRunId: "CR_policy", conclusion: "SUCCESS" });
    input.evidence!.required.push("Policy");
    const record = {
      ...proof,
      observation: undefined,
      check_ids: { Verify: mode === "replaced" ? "CR_old" : "CR_789" },
    };
    write("api", {
      errors: mode === "partial data" ? [{ message: "partial" }] : undefined,
      data: {
        node: {
          id: "CR_policy",
          name: "Policy",
          status: "COMPLETED",
          conclusion: "SUCCESS",
          checkSuite: {
            app: { databaseId: mode === "wrong App" ? 71 : 72 },
            commit: { oid: mode === "wrong SHA" ? base : head },
          },
          summary: JSON.stringify(record),
        },
      },
    });
    writeFileSync(
      file("gh"),
      `#!/bin/sh
set -e
if [ "$1" = api ]; then
  [ "$4" = graphql ]
  [ "$8" = id=CR_policy ]
  /bin/cat "${root}/api"
else
  [ "$1" = pr ]
  /bin/cat "${root}/live"
fi
`,
    );
    const result = collectGate(config, input, signal);
    if (mode === "valid") await expect(result).resolves.toMatchObject({ may_land: true });
    else await expect(result).rejects.toThrow();
  },
);
