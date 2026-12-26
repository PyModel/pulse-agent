// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { describe, expect, it } from "vitest";
import { RunReport, isCommittable, isPushable } from "../../src/core/models.js";
import type { CIJob, GitSnapshot, JobResult } from "../../src/core/models.js";
import {
  DoctorOutputSchema,
  ErrorOutputSchema,
  GateVerdictOutputSchema,
  GenerateDryRunOutputSchema,
  GenerateOutputSchema,
  HistoryOutputSchema,
  PROTOCOL_SCHEMA_VERSION,
  PrOutputSchema,
  RunDryRunOutputSchema,
  RunEventSchema,
  RunNoJobsOutputSchema,
  RunOutputSchema,
} from "../../src/core/protocol.js";

function result(overrides: Partial<JobResult> = {}): JobResult {
  return {
    name: "test",
    status: "passed",
    attempts: 1,
    driver: null,
    errorLog: "",
    skipReason: null,
    filesModified: false,
    ...overrides,
  };
}

describe("RunReport", () => {
  describe("overallStatus", () => {
    it("returns passed when all non-skipped jobs pass", () => {
      const report = new RunReport([
        result({ name: "lint", status: "passed" }),
        result({ name: "test", status: "passed" }),
      ]);
      expect(report.overallStatus).toBe("passed");
    });

    it("returns failed when one job is escalated", () => {
      const report = new RunReport([
        result({ name: "lint", status: "passed" }),
        result({ name: "test", status: "escalated" }),
      ]);
      expect(report.overallStatus).toBe("failed");
    });

    it("returns failed when all jobs are skipped", () => {
      const report = new RunReport([
        result({ name: "deploy", status: "skipped" }),
        result({ name: "sync", status: "skipped" }),
      ]);
      expect(report.overallStatus).toBe("failed");
    });

    it("ignores skipped jobs when determining status", () => {
      const report = new RunReport([
        result({ name: "lint", status: "passed" }),
        result({ name: "deploy", status: "skipped" }),
      ]);
      expect(report.overallStatus).toBe("passed");
    });
  });

  describe("fixedJobs", () => {
    it("returns jobs that passed after a driver applied edits", () => {
      const report = new RunReport([
        result({ name: "lint", status: "passed", filesModified: false }),
        result({ name: "test", status: "passed", filesModified: true }),
        result({ name: "build", status: "escalated", filesModified: true }),
      ]);
      expect(report.fixedJobs).toEqual(["test"]);
    });

    it("ignores attempts count when deriving fixedJobs", () => {
      const report = new RunReport([
        result({ name: "a", status: "passed", attempts: 3, filesModified: false }),
        result({ name: "b", status: "passed", attempts: 1, filesModified: true }),
      ]);
      expect(report.fixedJobs).toEqual(["b"]);
    });

    it("returns empty array when no jobs modified files", () => {
      const report = new RunReport([
        result({ name: "lint", status: "passed", filesModified: false }),
      ]);
      expect(report.fixedJobs).toEqual([]);
    });
  });

  describe("exitCode", () => {
    it("returns 0 when passed", () => {
      const report = new RunReport([result({ status: "passed" })]);
      expect(report.exitCode()).toBe(0);
    });

    it("returns 1 when failed", () => {
      const report = new RunReport([result({ status: "escalated" })]);
      expect(report.exitCode()).toBe(1);
    });
  });

  describe("toDict", () => {
    it("serializes to a plain object with snake_case keys", () => {
      const report = new RunReport(
        [result({ name: "lint", status: "passed", attempts: 1, skipReason: null })],
        "claude",
      );
      const d = report.toDict();
      expect(d.agent).toBe("claude");
      expect(d.overall_status).toBe("passed");
      expect(Array.isArray(d.jobs)).toBe(true);
      const jobs = d.jobs as Record<string, unknown>[];
      expect(jobs[0]?.name).toBe("lint");
      expect(jobs[0]?.skip_reason).toBeNull();
      expect(jobs[0]?.error_log).toBe("");
      expect(jobs[0]?.files_modified).toBe(false);
    });
  });
});

describe("GitSnapshot helpers", () => {
  it("committable when clean and on a branch", () => {
    const snap: GitSnapshot = { clean: true, branch: "main", hasRemote: true, ahead: 0 };
    expect(isCommittable(snap)).toBe(true);
  });

  it("not committable when dirty", () => {
    const snap: GitSnapshot = { clean: false, branch: "main", hasRemote: true, ahead: 0 };
    expect(isCommittable(snap)).toBe(false);
  });

  it("not committable when detached HEAD", () => {
    const snap: GitSnapshot = { clean: true, branch: null, hasRemote: false, ahead: 0 };
    expect(isCommittable(snap)).toBe(false);
  });

  it("pushable only when clean on tracked non-default branch with finite ahead > 0 (R102)", () => {
    expect(isPushable({ clean: true, branch: "feat/fix", hasRemote: true, ahead: 1 })).toBe(true);
    expect(isPushable({ clean: true, branch: "main", hasRemote: true, ahead: 1 })).toBe(false);
    expect(isPushable({ clean: true, branch: "master", hasRemote: true, ahead: 2 })).toBe(false);
    expect(isPushable({ clean: true, branch: "feat/fix", hasRemote: true, ahead: 0 })).toBe(false);
    expect(
      isPushable({
        clean: true,
        branch: "feat/fix",
        hasRemote: true,
        ahead: Number.POSITIVE_INFINITY,
      }),
    ).toBe(false);
    expect(
      isPushable({ clean: true, branch: "feat/fix", hasRemote: true, ahead: Number.NaN }),
    ).toBe(false);
    expect(isPushable({ clean: true, branch: "feat/fix", hasRemote: false, ahead: 1 })).toBe(false);
    expect(isPushable({ clean: false, branch: "feat/fix", hasRemote: true, ahead: 1 })).toBe(false);
    expect(isPushable({ clean: true, branch: null, hasRemote: true, ahead: 1 })).toBe(false);
  });

  it("supports optional CIJob and RunReport telemetry fields (EN1, EN8)", () => {
    const job: CIJob = {
      name: "unit",
      stage: "test",
      script: ["bun test"],
      image: null,
      sourceFile: ".gitlab-ci.yml",
      skipReason: null,
      rawId: "unit_job",
      shellMode: "single-shell",
      workingDir: "packages/app",
      env: { NODE_ENV: "test" },
    };
    expect(job.shellMode).toBe("single-shell");

    const report = new RunReport(
      [result({ name: "unit", durationSeconds: 1.5, exitCode: 0 })],
      "claude",
      2.0,
    );
    const dict = report.toDict();
    expect(dict.duration_seconds).toBe(2.0);
    const jobs = dict.jobs as Record<string, unknown>[];
    expect(jobs[0]?.duration_seconds).toBe(1.5);
    expect(jobs[0]?.exit_code).toBe(0);
  });
});

describe("Protocol schemas strictness (R104, EN14)", () => {
  it("rejects unknown extra fields on non-passthrough schemas", () => {
    expect(() =>
      DoctorOutputSchema.parse({
        schema_version: PROTOCOL_SCHEMA_VERSION,
        ok: true,
        checks: [],
        agents: { available: [], configured: [], builtin: [] },
        extra: 1,
      }),
    ).toThrow();
    expect(() =>
      RunDryRunOutputSchema.parse({
        schema_version: PROTOCOL_SCHEMA_VERSION,
        mode: "dry_run",
        agent: "claude",
        runnable_count: 0,
        skipped_count: 0,
        jobs: [],
        unexpected: true,
      }),
    ).toThrow();
    expect(() =>
      RunOutputSchema.parse({
        schema_version: PROTOCOL_SCHEMA_VERSION,
        agent: "claude",
        overall_status: "passed",
        jobs: [],
        delivery: { sha: null, pushed: false, reason: "ok" },
        bogus: "x",
      }),
    ).toThrow();
    expect(() =>
      RunNoJobsOutputSchema.parse({
        schema_version: PROTOCOL_SCHEMA_VERSION,
        agent: "claude",
        overall_status: "failed",
        jobs: [],
        reason: "none",
        extra: "nope",
      }),
    ).toThrow();
    expect(() =>
      RunEventSchema.parse({
        schema_version: PROTOCOL_SCHEMA_VERSION,
        type: "run_error",
        timestamp: new Date().toISOString(),
        message: "err",
        extra: 1,
      }),
    ).toThrow();
    expect(() =>
      GenerateDryRunOutputSchema.parse({
        schema_version: PROTOCOL_SCHEMA_VERSION,
        mode: "dry_run",
        languages: [],
        packageManager: null,
        frameworks: [],
        ciPlatform: null,
        hasTestJobs: false,
        existingCIFile: null,
        extra: 1,
      }),
    ).toThrow();
    expect(() =>
      GenerateOutputSchema.parse({
        schema_version: PROTOCOL_SCHEMA_VERSION,
        agent: "claude",
        generated: "jobs: {}",
        extra: 1,
      }),
    ).toThrow();
    expect(() =>
      HistoryOutputSchema.parse({
        schema_version: PROTOCOL_SCHEMA_VERSION,
        finalized: [],
        ongoing: [],
        extra: 1,
      }),
    ).toThrow();
    expect(() =>
      ErrorOutputSchema.parse({
        schema_version: PROTOCOL_SCHEMA_VERSION,
        status: "error",
        message: "boom",
        extra: 1,
      }),
    ).toThrow();
  });

  it("keeps passthrough fields on GateVerdictOutputSchema", () => {
    const gate = GateVerdictOutputSchema.parse({
      schema_version: PROTOCOL_SCHEMA_VERSION,
      head_sha: "a".repeat(40),
      verdict: "0_HUMAN",
      class: 0,
      humans_required: 0,
      humans_available: 1,
      seats_short: 0,
      humans_counted: [],
      reapproval_needed: [],
      signals_required: [],
      waived: [],
      follow_up: [],
      may_land: true,
      blocked_by: [],
      reasons: [],
      policy_files: [],
      inline_reads: [],
      verified_pr: true,
    });
    expect(gate.verified_pr).toBe(true);
  });
});

describe("verified PR output", () => {
  const head = "c".repeat(40);
  const gate = {
    pr: 7,
    head_sha: head,
    verdict: "0_HUMAN",
    verified_pr: true,
    may_land: true,
    blocked_by: [],
    inline_reads: [],
    waived: [],
    session_approvals: [],
  };
  const evidence = {
    checks: [{ name: "unit", checkRunId: "CR_1", conclusion: "SUCCESS" }],
    required: ["unit"],
    approvalIds: [],
    reviewDecision: null,
    requirements: {
      approvals: { current: 0, requiredCount: 0 },
      conversationsResolved: { resolved: true, unresolvedCount: 0 },
    },
  };
  const snapshot = {
    head,
    state: "green",
    draft: false,
    reasons: [],
    failedChecks: [],
    evidence,
    target: { baseBranch: "main", baseRefOid: head, baseTipOid: head, headRepo: "owner/repo" },
  };
  const base = { schema_version: 1, repo: "owner/repo", pr: 7 };
  const ready = { ...base, status: "ready", gate, snapshot };
  it.each([
    { repo: "not a repository" },
    { gate: undefined },
    { snapshot: undefined },
    { verification: "unavailable" },
    { files: ["a.ts"] },
    { gate: { ...gate, pr: 8 } },
    { gate: { ...gate, head_sha: "d".repeat(40) } },
    { gate: { ...gate, verified_pr: false } },
    { gate: { ...gate, may_land: false, blocked_by: ["approval"] } },
    { snapshot: { ...snapshot, target: undefined } },
    { snapshot: { ...snapshot, draft: true } },
    { snapshot: { ...snapshot, readyDelayMs: 100 } },
    { snapshot: { ...snapshot, evidence: { ...evidence, checks: [] } } },
    { snapshot: { ...snapshot, evidence: { ...evidence, required: ["lint"] } } },
    { snapshot: { ...snapshot, evidence: { ...evidence, reviewDecision: "CHANGES_REQUESTED" } } },
  ])("rejects inconsistent readiness %#", (patch) => {
    expect(PrOutputSchema.safeParse({ ...ready, ...patch }).success).toBe(false);
  });
  it.each([
    { status: "stale", snapshot },
    { status: "stale", head, previousTarget: snapshot.target, snapshot },
    { status: "failed", snapshot: { ...snapshot, state: "failed", failedChecks: ["unit"] } },
    { status: "blocked", snapshot, gate },
    {
      status: "blocked",
      snapshot,
      gate: { ...gate, pr: 8, may_land: false, blocked_by: ["review"] },
    },
    { status: "failed", snapshot },
    { status: "local_candidate", files: [], snapshot },
    { status: "not_reproduced", files: ["unexpected"], snapshot },
    { status: "local_candidate", files: ["a"], verification: "unavailable" },
  ])("rejects inconsistent non-ready status %#", (patch) => {
    expect(PrOutputSchema.safeParse({ ...base, ...patch }).success).toBe(false);
  });
  it("retains extension fields on ready and preserves unavailable refresh evidence", () => {
    expect(PrOutputSchema.parse({ ...ready, extra_field: "kept" }).extra_field).toBe("kept");
    const unavailable = {
      ...base,
      status: "local_candidate",
      files: ["src/a.ts"],
      head,
      verification: "unavailable",
      error: "offline",
    };
    expect(PrOutputSchema.parse(unavailable)).toEqual(unavailable);
  });
});
