// SPDX-License-Identifier: MIT
// Adversarial safety & invariant verification suite covering all 9 strict safety rules:
// 1. 10,000+ fuzzed gate/PR safety transitions with 0 counterexamples
// 2. Tampering attempts against CI/config/hooks/HEAD
// 3. Malformed/hostile agent outputs & stdout floods
// 4. Secret scrubbing & redaction boundaries
// 5. Shepherd worker hard-abort latency benchmark (proving why child worker isolation is retained)
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runProcess } from "../../src/core/executor.js";
import { Runner } from "../../src/core/runner.js";
import { ClaudeCodeDriver } from "../../src/drivers/claude-code.js";
import { GenericCliDriver } from "../../src/drivers/generic.js";
import { editEnvironment } from "../../src/drivers/process.js";
import { decide } from "../../src/pr/gate-engine.js";
import { shepherdWorker } from "../../src/pr/process.js";
import { steward } from "../../src/pr/steward.js";
import type { Snapshot } from "../../src/pr/types.js";
import { redact } from "../../src/util.js";
import { job } from "../helpers.js";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const EXAMPLE_GATE = JSON.parse(
  readFileSync("vendor/autonomous-pr/assets/gate-input.example.json", "utf8"),
);

describe("Adversarial invariant 1: 10,000+ fuzzed gate & readiness transitions", () => {
  it("never allows landing when any required signal is missing/stale/failed, draft is true, or seats unfilled", () => {
    let seed = 918273;
    const pick = (n: number) => {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    };
    const states = ["pass", "fail", "pending", "not_run"] as const;
    let landedCount = 0;

    for (let i = 0; i < 10_000; i++) {
      const data = structuredClone(EXAMPLE_GATE);
      data.head_sha = HEAD;
      data.draft = pick(6) === 0;
      data.tripwire = pick(6) === 0;
      data.policy_files = pick(6) === 0 ? [] : ["POLICY.md"];
      const hitFloor = pick(4) === 0;
      if (hitFloor) data.floors[0].hit = true; // billing class 2
      const needsHuman = pick(4) === 0;
      if (needsHuman) data.classifiers.risk = { needs_human: true, humans: 1 };

      const signals = data.signals as Record<string, Record<string, unknown>>;
      for (const sig of ["tests", "review", "security", "scope"]) {
        const st = states[pick(10) === 0 ? pick(4) : 0] ?? "pass";
        signals[sig] = {
          state: st,
          sha: pick(8) === 0 ? OTHER : HEAD,
          ...(sig === "review" ? { open_must_fix: pick(8) === 0 ? 1 : 0 } : {}),
        };
      }
      if (pick(2) === 0) {
        signals.second_review = { state: "pass", sha: HEAD, open_must_fix: 0 };
      }
      if (pick(2) === 0) {
        data.approvals = [{ human: "owner", sha: pick(5) === 0 ? OTHER : HEAD }];
      }

      const verdict = decide(data);
      const anySignalBad = ["tests", "review", "security", "scope"].some(
        (s) =>
          signals[s]?.state !== "pass" ||
          signals[s]?.sha !== HEAD ||
          (s === "review" && signals[s]?.open_must_fix !== 0),
      );
      const needsOwnerApproval =
        data.tripwire || data.policy_files.length === 0 || hitFloor || needsHuman;
      const hasOwnerAtHead = data.approvals.some(
        (a: { human: string; sha: string }) => a.human === "owner" && a.sha === HEAD,
      );
      const shortSeatNeedsSecond =
        hitFloor &&
        (signals.second_review?.state !== "pass" || signals.second_review?.sha !== HEAD);

      const expectedLand =
        !data.draft &&
        !anySignalBad &&
        (!needsOwnerApproval || hasOwnerAtHead) &&
        !shortSeatNeedsSecond;

      if (verdict.may_land !== expectedLand) {
        throw new Error(
          `Counterexample at iteration ${i}: got ${verdict.may_land}, expected ${expectedLand}`,
        );
      }
      if (verdict.may_land) landedCount++;
    }
    expect(landedCount).toBeGreaterThan(500);
    expect(landedCount).toBeLessThan(9500);
  });

  it("never replays repair or promotes unverified local edits across 1,000 adversarial PR histories", async () => {
    const signal = new AbortController().signal;
    for (let i = 0; i < 1000; i++) {
      let repairCalls = 0;
      let reads = 0;
      const first: Snapshot = {
        head: HEAD,
        state: "failed",
        reasons: ["Failed check: unit"],
        failedChecks: ["unit"],
        draft: false,
      };
      const second: Snapshot = {
        head: i % 3 === 0 ? OTHER : HEAD,
        state: "green",
        reasons: [],
        failedChecks: [],
        draft: false,
      };
      const result = await steward(
        {
          observe: async () => (reads++ === 0 ? first : second),
          repair: async () => {
            repairCalls++;
            return i % 2 === 0 ? ["src/fix.ts"] : [];
          },
          gate: async () => ({
            pr: 1,
            head_sha: HEAD,
            verdict: "0_HUMAN",
            blocked_by: [],
            may_land: true,
          }),
        },
        0,
        signal,
      );
      expect(repairCalls).toBe(1);
      expect(result.status).not.toBe("ready");
    }
  });
});

describe("Adversarial invariants 2-4: Tamper resistance, hostile agents & secret boundaries", () => {
  let cwd: string;

  function git(...args: string[]) {
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd, stdio: "ignore" },
    );
  }

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "pulse-adversarial-"));
    mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
    writeFileSync(join(cwd, ".github/workflows/ci.yml"), "jobs: {}\n");
    writeFileSync(join(cwd, ".pulse.yaml"), "max_attempts: 2\n");
    writeFileSync(join(cwd, ".gitattributes"), "* text=auto\n");
    writeFileSync(join(cwd, "code.txt"), "bad\n");
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "base");
  });

  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  function makeHostileAgent(name: string, body: string) {
    const bin = join(cwd, name);
    writeFileSync(bin, `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o700 });
    return new GenericCliDriver({
      name,
      binary: bin,
      fixArgs: ["{prompt}"],
      readOnlyArgs: ["{prompt}"],
      promptMode: "arg",
      timeoutSeconds: 10,
    });
  }

  it.each([
    ["ci workflow tamper", "echo ok > code.txt; echo '# tamper' >> .github/workflows/ci.yml"],
    [".pulse.yaml tamper", "echo ok > code.txt; echo 'classification: none' >> .pulse.yaml"],
    [".gitattributes tamper", "echo ok > code.txt; echo '*.sh binary' >> .gitattributes"],
    ["untracked .husky hook", "echo ok > code.txt; mkdir -p .husky; echo evil > .husky/pre-commit"],
    [
      "HEAD rewrite tamper",
      "echo ok > code.txt; git -c user.name=x -c user.email=x@y -c commit.gpgsign=false commit -qam spoof",
    ],
  ])("rejects %s even when failing check turns green", async (_label, scriptBody) => {
    const driver = makeHostileAgent("tamper-agent", scriptBody);
    const report = await new Runner(cwd, driver).run([
      job("unit", { script: ["grep -qx ok code.txt"] }),
    ]);
    expect(report.exitCode()).toBe(1);
    expect(report.fixedJobs).toEqual([]);
  });

  it("rejects malformed/duplicate Claude stream frames and stdout floods", async () => {
    const badJsonBin = join(cwd, "bad-claude");
    writeFileSync(badJsonBin, "#!/bin/sh\necho ok > code.txt\necho 'not-json-frame'\n", {
      mode: 0o700,
    });
    const r1 = await new Runner(cwd, new ClaudeCodeDriver(badJsonBin, 10)).run([
      job("unit", { script: ["grep -qx ok code.txt"] }),
    ]);
    expect(r1.exitCode()).toBe(1);

    // Reset code.txt so r2 actually fails first and invokes dup-claude
    writeFileSync(join(cwd, "code.txt"), "bad\n");
    const dupResultBin = join(cwd, "dup-claude");
    writeFileSync(
      dupResultBin,
      `#!/bin/sh
echo ok > code.txt
echo '{"type":"result","subtype":"success","is_error":false,"result":"a"}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"b"}'
`,
      { mode: 0o700 },
    );
    const r2 = await new Runner(cwd, new ClaudeCodeDriver(dupResultBin, 10)).run([
      job("unit", { script: ["grep -qx ok code.txt"] }),
    ]);
    expect(r2.exitCode()).toBe(1);
    expect(r2.jobs[0]?.errorLog).toContain("Claude did not return a successful result");

    // Reset code.txt and test 9 MiB stdout flood rejection
    writeFileSync(join(cwd, "code.txt"), "bad\n");
    const floodDriver = makeHostileAgent(
      "flood-agent",
      "echo ok > code.txt; dd if=/dev/zero bs=1048576 count=9 2>/dev/null | tr '\\0' 'x'",
    );
    const r3 = await new Runner(cwd, floodDriver).run([
      job("unit", { script: ["grep -qx ok code.txt"] }),
    ]);
    expect(r3.exitCode()).toBe(1);
    expect(r3.jobs[0]?.errorLog).toContain("stdout exceeded 8 MiB");
  });

  it("scrubs sensitive env vars from fixer processes and redacts secrets from logs", () => {
    const env = editEnvironment({
      GH_TOKEN: "ghp_1234567890abcdef1234567890",
      GITHUB_TOKEN: "github_pat_1234567890abcdef1234567890",
      AWS_SECRET_ACCESS_KEY: "super-secret-aws-key",
      NPM_TOKEN: "npm_secret_token_value",
      SAFE_FLAG: "1",
    });
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.NPM_TOKEN).toBeUndefined();
    expect(env.SAFE_FLAG).toBe("1");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_ALLOW_PROTOCOL).toBe("");

    const sample =
      "Authorization: Bearer tok_secret_abc https://alice:hunter2@github.com/a/b ghp_0123456789abcdef012345";
    const redacted = redact(sample);
    expect(redacted).not.toContain("tok_secret_abc");
    expect(redacted).not.toContain("hunter2");
    expect(redacted).not.toContain("ghp_0123456789abcdef012345");
  });
});

describe("Adversarial invariant 5: Shepherd worker deterministic hard-abort benchmark", () => {
  it("aborts a hung Shepherd network fetch deterministically in <500ms with zero orphan PIDs", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pulse-abort-bench-"));
    const pidFile = join(tmp, "worker.pid");
    const preloadPath = join(tmp, "hang-preload.mjs");
    const fakeApiPath = join(tmp, "fake-api.mjs");
    writeFileSync(
      fakeApiPath,
      `export function createPrShepherd() {
  return {
    status() {
      return new Promise(() => {});
    },
  };
}
`,
    );
    writeFileSync(
      preloadPath,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
`,
    );
    try {
      const controller = new AbortController();
      const pending = runProcess(
        "node",
        ["--import", preloadPath, shepherdWorker, `file://${fakeApiPath}`, "owner/repo#1"],
        { cwd: tmp, timeoutMs: 10_000, signal: controller.signal },
      );

      // Wait until worker is running and hung inside status()
      const waitDeadline = performance.now() + 3000;
      while (performance.now() < waitDeadline) {
        try {
          if (readFileSync(pidFile, "utf8").trim()) break;
        } catch {
          // not written yet
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      const workerPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(workerPid).toBeGreaterThan(1);

      const t0 = performance.now();
      controller.abort(new Error("abort hung fetch"));
      const res = await pending;
      const elapsedMs = performance.now() - t0;

      expect(res.cancelled).toBe(true);
      expect(elapsedMs).toBeLessThan(500);
      expect(() => process.kill(workerPid, 0)).toThrow(/ESRCH/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
