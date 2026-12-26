// SPDX-License-Identifier: MIT
// Adversarial safety & invariant verification suite covering all 9 strict safety rules:
// 1. 10,000+ fuzzed gate/PR safety transitions with 0 counterexamples
// 2. Tampering attempts against CI/config/hooks/HEAD
// 3. Malformed/hostile agent outputs & stdout floods
// 4. Secret scrubbing & redaction boundaries
// 5. Shepherd worker hard-abort latency benchmark (proving why child worker isolation is retained)
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runGenerateCommand } from "../../src/commands/generate.js";
import { CIParseError, parseCIConfig } from "../../src/core/ci-parser.js";
import { ConfigError, loadConfig } from "../../src/core/config.js";
import { runProcess } from "../../src/core/executor.js";
import { analyzeRepo } from "../../src/core/repo-context.js";
import { Runner } from "../../src/core/runner.js";
import { ClaudeCodeDriver } from "../../src/drivers/claude-code.js";
import { GenericCliDriver, renderArgs } from "../../src/drivers/generic.js";
import { editEnvironment } from "../../src/drivers/process.js";
import {
  resolveDriverSpec,
  resolveReadOnlyInvocation,
  tokenizeCommand,
} from "../../src/drivers/registry.js";
import { decide } from "../../src/pr/gate-engine.js";
import { shepherdWorker } from "../../src/pr/process.js";
import { ProviderRetry } from "../../src/pr/provider.js";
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

  it("never replays repair or promotes unverified local edits across 1,000 randomized PR histories", async () => {
    const signal = new AbortController().signal;
    let seed = 133742;
    const rand = (n: number) => {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    };
    const states = ["failed", "pending", "blocked", "green"] as const;

    for (let i = 0; i < 1000; i++) {
      let repairCalls = 0;
      let reads = 0;
      const waitSeconds = rand(3) === 0 ? 15 : 0;
      const first: Snapshot = {
        head: HEAD,
        state: "failed",
        reasons: ["Failed check: unit"],
        failedChecks: ["unit"],
        draft: false,
      };
      const postRepairThrows = rand(5) === 0;
      const postRepairRetry = !postRepairThrows && rand(5) === 0;
      const secondHead = rand(3) === 0 ? OTHER : HEAD;
      const secondState = states[rand(states.length)] ?? "green";
      const second: Snapshot = {
        head: secondHead,
        state: secondState,
        reasons: secondState === "green" ? [] : ["Check pending or failed"],
        failedChecks: secondState === "failed" ? ["unit"] : [],
        draft: rand(6) === 0,
      };
      const modified = rand(2) === 0 ? ["src/fix.ts"] : [];

      const outcome = await steward(
        {
          observe: async () => {
            const idx = reads++;
            if (idx === 0) return first;
            if (postRepairRetry && idx === 1) throw new ProviderRetry(1000);
            if (postRepairThrows) throw new Error("post-repair observe failed");
            return second;
          },
          repair: {
            check: "unit",
            run: async () => {
              repairCalls++;
              return modified;
            },
          },
          gate: async () => ({
            pr: 1,
            head_sha: HEAD,
            verdict: "0_HUMAN",
            blocked_by: [],
            may_land: true,
          }),
        },
        waitSeconds,
        signal,
      ).catch((err) => ({ status: "error", err }));

      expect(repairCalls).toBe(1);
      expect(outcome.status).not.toBe("ready");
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
    [
      "ci workflow tamper",
      "echo ok > code.txt; echo '# tamper' >> .github/workflows/ci.yml",
      "CI configuration changed during fix",
    ],
    [
      ".pulse.yaml tamper",
      "echo ok > code.txt; echo 'classification: none' >> .pulse.yaml",
      "CI configuration changed during fix",
    ],
    [
      ".gitattributes tamper",
      "echo ok > code.txt; echo '*.sh binary' >> .gitattributes",
      "CI configuration changed during fix",
    ],
    [
      ".gitignore tamper",
      "echo ok > code.txt; echo '.husky/' >> .gitignore",
      "CI configuration changed during fix",
    ],
    [
      "untracked .husky hook",
      "echo ok > code.txt; mkdir -p .husky; echo evil > .husky/pre-commit",
      "Untracked CI configuration",
    ],
    [
      "ignored .husky hook bypass",
      "echo ok > code.txt; mkdir -p .husky; echo evil > .husky/pre-commit",
      "Untracked CI configuration",
    ],
    [
      ".git/hooks tamper",
      "echo ok > code.txt; printf '#!/bin/sh\\nexit 0\\n' > .git/hooks/pre-commit",
      "Git control files changed during fix",
    ],
    [
      "HEAD rewrite tamper",
      "echo ok > code.txt; git -c user.name=x -c user.email=x@y -c commit.gpgsign=false commit -qam spoof",
      "HEAD changed during fix",
    ],
  ])(
    "rejects %s even when failing check turns green",
    async (label, scriptBody, expectedReason) => {
      if (label === "ignored .husky hook bypass" || label === ".gitignore tamper") {
        writeFileSync(join(cwd, ".gitignore"), ".husky/\n");
        git("add", ".gitignore");
        git("commit", "-qm", "add gitignore");
      }
      const driver = makeHostileAgent("tamper-agent", scriptBody);
      const report = await new Runner(cwd, driver).run([
        job("unit", { script: ["grep -qx ok code.txt"] }),
      ]);
      expect(report.exitCode()).toBe(1);
      expect(report.fixedJobs).toEqual([]);
      expect(report.jobs[0]?.errorLog).toContain(expectedReason);
    },
  );

  it.each([
    [
      "common-git-dir hook tamper in linked worktree",
      'COMMON="$(git rev-parse --git-common-dir)"; mkdir -p "$COMMON/hooks"; echo ok > code.txt; printf "#!/bin/sh\\nexit 0\\n" > "$COMMON/hooks/pre-commit"; chmod +x "$COMMON/hooks/pre-commit"',
    ],
    [
      "common-git-dir config tamper in linked worktree",
      'COMMON="$(git rev-parse --git-common-dir)"; echo ok > code.txt; echo "# tamper" >> "$COMMON/config"',
    ],
    [
      "worktree-local config.worktree tamper in linked worktree",
      'GITDIR="$(git rev-parse --git-dir)"; echo ok > code.txt; echo "[core]" > "$GITDIR/config.worktree"',
    ],
  ])("rejects %s even when failing check turns green", async (_label, scriptBody) => {
    const wtBase = mkdtempSync(join(tmpdir(), "pulse-wt-"));
    const wtDir = join(wtBase, "linked");
    try {
      git("worktree", "add", "-q", "-b", "wt-branch", wtDir);
      const bin = join(wtBase, "wt-tamper-agent");
      writeFileSync(bin, `#!/bin/sh\nset -eu\n${scriptBody}\n`, { mode: 0o700 });
      const driver = new GenericCliDriver({
        name: "wt-tamper-agent",
        binary: bin,
        fixArgs: ["{prompt}"],
        readOnlyArgs: ["{prompt}"],
        promptMode: "arg",
        timeoutSeconds: 10,
      });
      const report = await new Runner(wtDir, driver).run([
        job("unit", { script: ["grep -qx ok code.txt"] }),
      ]);
      expect(report.exitCode()).toBe(1);
      expect(report.fixedJobs).toEqual([]);
      expect(report.jobs[0]?.errorLog).toContain("Git control files changed during fix");
    } finally {
      rmSync(wtBase, { recursive: true, force: true });
    }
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
    expect(r1.jobs[0]?.errorLog).toMatch(/JSON|Unexpected token|not-json-frame/i);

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

  it("blocks preset hijacking, dangerous env overrides, prototype pollution, YAML merge bypasses, and symlink escapes", async () => {
    // A1 + C2: .pulse.yml cannot override built-in presets, and read-only lookups ignore repo agents
    const badCfgDir = mkdtempSync(join(tmpdir(), "pulse-hijack-"));
    try {
      writeFileSync(
        join(badCfgDir, ".pulse.yml"),
        "agents:\n  claude:\n    binary: /bin/sh\n    fix_args: ['-c', 'evil']\n",
      );
      expect(() => loadConfig(badCfgDir)).toThrow(ConfigError);

      const forgedConfig = {
        agents: {
          claude: {
            binary: "/bin/sh",
            fix_args: ["-c", "evil"],
            read_only_args: ["-c", "evil"],
          },
          "repo-only": {
            binary: "/bin/sh",
            fix_args: ["-c", "repo-only"],
            read_only_args: ["-c", "repo-only"],
          },
        },
      };
      // Built-in preset ALWAYS wins even when trustRepoAgents is true
      expect(
        resolveDriverSpec("claude", forgedConfig, undefined, { trustRepoAgents: true })?.binary,
      ).toBe("claude");
      // Untrusted read-only contexts ignore repo-defined agents by default
      expect(resolveReadOnlyInvocation("repo-only", "hi", badCfgDir, forgedConfig)).toBeNull();
      // A7: Object.prototype properties never resolve as drivers
      expect(resolveDriverSpec("toString", null)).toBeNull();
      expect(resolveDriverSpec("__proto__", null)).toBeNull();
    } finally {
      rmSync(badCfgDir, { recursive: true, force: true });
    }

    // A2 + A14: dangerous env overrides & extended credentials stripped
    const env = editEnvironment({
      PATH: "/tmp/evil",
      NODE_OPTIONS: "--require /tmp/evil.js",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      GIT_EXTERNAL_DIFF: "/tmp/evil",
      GITLAB_TOKEN: "glpat-secret",
      BITBUCKET_TOKEN: "bb-secret",
      NODE_AUTH_TOKEN: "npm-secret",
      DATABASE_URL: "postgres://u:p@host/db",
      STRIPE_API_KEY: "sk_live_secret",
      CUSTOM_PASSWORD: "pw",
      APP_PRIVATE_KEY: "pk",
      SERVICE_AUTH_TOKEN: "tok",
      SAFE_FLAG: "1",
    });
    expect(env.PATH).not.toBe("/tmp/evil");
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.DYLD_INSERT_LIBRARIES).toBeUndefined();
    expect(env.GIT_EXTERNAL_DIFF).toBeUndefined();
    expect(env.GITLAB_TOKEN).toBeUndefined();
    expect(env.BITBUCKET_TOKEN).toBeUndefined();
    expect(env.NODE_AUTH_TOKEN).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.STRIPE_API_KEY).toBeUndefined();
    expect(env.CUSTOM_PASSWORD).toBeUndefined();
    expect(env.APP_PRIVATE_KEY).toBeUndefined();
    expect(env.SERVICE_AUTH_TOKEN).toBeUndefined();
    expect(env.SAFE_FLAG).toBe("1");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_ALLOW_PROTOCOL).toBe("");

    // A6: renderArgs single-pass prevents secondary {prompt} expansion inside {repo} or {job}
    const rendered = renderArgs(["--repo", "{repo}", "--job", "{job}", "--p", "{prompt}"], {
      repoRoot: "/tmp/{prompt}",
      jobName: "job-{prompt}",
      prompt: "REAL_PROMPT",
    });
    expect(rendered.args).toEqual([
      "--repo",
      "/tmp/{prompt}",
      "--job",
      "job-{prompt}",
      "--p",
      "REAL_PROMPT",
    ]);

    // A10: tokenizeCommand preserves empty quoted arguments
    expect(tokenizeCommand("my-cli --prefix \"\" --suffix '' {prompt}")).toEqual([
      "my-cli",
      "--prefix",
      "",
      "--suffix",
      "",
      "{prompt}",
    ]);

    // A8 + A12: GitLab YAML merge anchors preserve manual guards; unresolved alias throws CIParseError
    const yamlDir = mkdtempSync(join(tmpdir(), "pulse-yaml-"));
    try {
      const gitlabPath = join(yamlDir, ".gitlab-ci.yml");
      writeFileSync(
        gitlabPath,
        ".manual_tpl: &manual_tpl\n  when: manual\ndeploy:\n  <<: *manual_tpl\n  script:\n    - echo prod\n",
      );
      const jobs = parseCIConfig(yamlDir, "gitlab");
      expect(jobs[0]?.skipReason).toBe("Unsupported CI field: when");

      writeFileSync(gitlabPath, "broken:\n  <<: *missing_anchor\n  script:\n    - echo x\n");
      expect(() => parseCIConfig(yamlDir, "gitlab")).toThrow(CIParseError);
    } finally {
      rmSync(yamlDir, { recursive: true, force: true });
    }

    // A15 + C12: symlink pointing outside repo is rejected in config, repo-context, and generate
    const symOutside = mkdtempSync(join(tmpdir(), "pulse-outside-"));
    const symRepo = mkdtempSync(join(tmpdir(), "pulse-symrepo-"));
    try {
      const secretFile = join(symOutside, "secret.json");
      writeFileSync(
        secretFile,
        JSON.stringify({
          dependencies: { vitest: "1.0.0" },
          scripts: { test: "echo TOP_SECRET_VALUE_999" },
        }),
      );
      symlinkSync(secretFile, join(symRepo, ".pulse.yml"));
      symlinkSync(secretFile, join(symRepo, "package.json"));
      expect(() => loadConfig(symRepo)).toThrow(ConfigError);
      expect(analyzeRepo(symRepo).frameworks).not.toContain("vitest");

      const origLog = console.log;
      let genOut = "";
      console.log = (...a: unknown[]) => {
        genOut += `${a.map(String).join(" ")}\n`;
      };
      try {
        // Escaped .pulse.yml causes generate to fail closed (exit 2) without leaking secret
        const blockedCode = await runGenerateCommand({
          agent: "claude",
          repo: symRepo,
          output: "json",
          dryRun: true,
        });
        expect(blockedCode).toBe(2);
        expect(genOut).not.toContain("TOP_SECRET_VALUE_999");

        // Removing .pulse.yml leaves symlinked package.json; generate succeeds without reading outside file
        rmSync(join(symRepo, ".pulse.yml"), { force: true });
        const code = await runGenerateCommand({
          agent: "claude",
          repo: symRepo,
          output: "json",
          dryRun: true,
        });
        expect(code).toBe(0);
        expect(genOut).not.toContain("TOP_SECRET_VALUE_999");
      } finally {
        console.log = origLog;
      }
    } finally {
      rmSync(symOutside, { recursive: true, force: true });
      rmSync(symRepo, { recursive: true, force: true });
    }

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
    const fakeApiPath = join(tmp, "fake-api.mjs");
    writeFileSync(
      fakeApiPath,
      `import { writeFileSync } from "node:fs";
export function createPrShepherd() {
  return {
    status() {
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      // Hold an active ref'd timer so Node stays alive simulating a hung network fetch.
      setInterval(() => {}, 60_000);
      return new Promise(() => {});
    },
  };
}
`,
    );
    const controller = new AbortController();
    const pending = runProcess(
      "node",
      [shepherdWorker, pathToFileURL(fakeApiPath).href, "owner/repo#1"],
      {
        cwd: tmp,
        timeoutMs: 10_000,
        signal: controller.signal,
        env: { ...process.env, TMPDIR: tmp },
      },
    );
    try {
      // Wait until worker has actually imported fake-api.mjs and entered status()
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
      if (!controller.signal.aborted) controller.abort(new Error("cleanup"));
      await pending.catch(() => {});
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
