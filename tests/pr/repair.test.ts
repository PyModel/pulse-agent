// SPDX-License-Identifier: MIT
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CIJob } from "../../src/core/models.js";
import { PulseLock } from "../../src/core/watcher.js";
import type { AgentDriver } from "../../src/drivers/types.js";
import {
  type RepairPlan,
  matchesRepairJob,
  parseGitHubOrigin,
  repair,
} from "../../src/pr/repair.js";
import type { Snapshot } from "../../src/pr/types.js";

describe("parseGitHubOrigin (R90, EN12)", () => {
  it.each([
    ["https://github.com/owner/repo", undefined, { host: "github.com", repo: "owner/repo" }],
    ["https://github.com/Owner/Repo.git", undefined, { host: "github.com", repo: "Owner/Repo" }],
    ["https://github.com/owner/repo/", undefined, { host: "github.com", repo: "owner/repo" }],
    [
      "https://x-access-token:ghs_abc123@github.com/owner/repo.git",
      undefined,
      { host: "github.com", repo: "owner/repo" },
    ],
    [
      "https://oauth2:secret@github.com:443/owner/repo.git",
      undefined,
      { host: "github.com", repo: "owner/repo" },
    ],
    ["http://github.com/owner/repo.git", undefined, { host: "github.com", repo: "owner/repo" }],
    [
      "ssh://git@github.com:22/owner/repo.git",
      undefined,
      { host: "github.com", repo: "owner/repo" },
    ],
    [
      "ssh://git@ssh.github.com:443/owner/repo.git",
      undefined,
      { host: "ssh.github.com", repo: "owner/repo" },
    ],
    ["git@github.com:owner/repo.git", undefined, { host: "github.com", repo: "owner/repo" }],
    ["git@github.com:owner/repo", undefined, { host: "github.com", repo: "owner/repo" }],
    [
      "git@ssh.github.com:owner/repo.git",
      undefined,
      { host: "ssh.github.com", repo: "owner/repo" },
    ],
    [
      "https://token@ghe.example.com:8443/org/service.git",
      "ghe.example.com",
      { host: "ghe.example.com", repo: "org/service" },
    ],
    [
      "git@ghe.example.com:org/service.git",
      "ghe.example.com",
      { host: "ghe.example.com", repo: "org/service" },
    ],
  ])("accepts valid GitHub origin %s", (url, host, expected) => {
    expect(parseGitHubOrigin(url, host)).toEqual(expected);
  });

  it.each([
    ["https://github.com.evil.com/owner/repo.git", undefined],
    ["https://github.com@evil.com/owner/repo.git", undefined],
    ["https://evil.com/github.com/owner/repo.git", undefined],
    ["git@github.com.evil.com:owner/repo.git", undefined],
    ["https://github.com/owner/..", undefined],
    ["https://github.com/owner/.", undefined],
    ["https://github.com/foo/../owner/repo.git", undefined],
    ["https://github.com/owner/repo/extra", undefined],
    ["https://github.com/owner/repo.git?ref=main", undefined],
    ["https://github.com/owner/repo.git#main", undefined],
    ["https://github.com:0/owner/repo.git", undefined],
    ["https://github.com:99999/owner/repo.git", undefined],
    ["file:///github.com/owner/repo.git", undefined],
    ["https://github.com/owner/repo.git", "ghe.example.com"],
    ["git@github.com:/owner/repo.git", undefined],
    ["https://github.com/owner%2frepo.git", undefined],
  ])("rejects spoofed or malformed origin %s", (url, host) => {
    expect(parseGitHubOrigin(url, host)).toBeNull();
  });
});

describe("matchesRepairJob (R89)", () => {
  const baseJob: CIJob = {
    name: "unit",
    stage: "workflow:ci.yml",
    script: ["echo ok"],
    image: null,
    sourceFile: "ci.yml",
    skipReason: null,
  };

  it("matches single-workflow jobs, disambiguated duplicate jobs, and rawId jobs", () => {
    expect(matchesRepairJob(baseJob, "ci.yml:unit")).toBe(true);
    expect(matchesRepairJob(baseJob, "other.yml:unit")).toBe(false);
    expect(matchesRepairJob(baseJob, "unit")).toBe(false);

    const disambiguated: CIJob = { ...baseJob, name: "ci.yml:unit" };
    expect(matchesRepairJob(disambiguated, "ci.yml:unit")).toBe(true);
    expect(matchesRepairJob(disambiguated, "ci.yml:ci.yml:unit")).toBe(false);

    const withRawId: CIJob = { ...baseJob, name: "ci.yml:unit-2", rawId: "unit" };
    expect(matchesRepairJob(withRawId, "ci.yml:unit")).toBe(true);
    expect(matchesRepairJob(withRawId, "ci.yml:unit-2")).toBe(false);
    expect(
      matchesRepairJob(
        { ...baseJob, name: "other.yml:unit", rawId: "other.yml:unit" },
        "other.yml:unit",
      ),
    ).toBe(false);
  });
});

describe("repair integration: duplicate job IDs, repoRoot/monorepo subdir, and URL origins (R89, R90, EN15)", () => {
  let tmp: string;
  let repo: string;
  let subDir: string;
  let otherDir: string;
  let head: string;
  let origCwd: string;
  let fixture: string;
  let fixtureHead: string;

  function git(...args: string[]): string {
    return execFileSync(
      "git",
      [
        "-C",
        repo,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgSign=false",
        ...args,
      ],
      { encoding: "utf8" },
    ).trim();
  }

  function makeDriver(targetFile: string, newContent: string): AgentDriver {
    return {
      name: "stub-agent",
      onOutput: null,
      async fix(ctx) {
        writeFileSync(join(ctx.repoRoot, targetFile), newContent, "utf8");
        return { applied: true, reason: "edited", driverLog: "ok" };
      },
    };
  }

  beforeAll(() => {
    fixture = mkdtempSync(join(tmpdir(), "pulse-repair-fixture-"));
    repo = fixture;
    mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
    mkdirSync(join(repo, "packages", "app"), { recursive: true });

    // Two workflows with the SAME job id `unit` to exercise disambiguateDuplicateJobs (R89).
    writeFileSync(
      join(repo, ".github", "workflows", "ci.yml"),
      "jobs:\n  unit:\n    steps:\n      - run: grep -qx good packages/app/value.txt\n",
    );
    writeFileSync(
      join(repo, ".github", "workflows", "extra.yml"),
      "jobs:\n  unit:\n    steps:\n      - run: echo extra\n",
    );
    writeFileSync(join(repo, target), "bad\n", "utf8");

    git("init", "-q");
    git(
      "remote",
      "add",
      "origin",
      "https://x-access-token:ghs_testtoken@github.com/owner/demo.git",
    );
    git("add", ".");
    git("commit", "-qm", "initial");
    fixtureHead = git("rev-parse", "HEAD");
    return () => rmSync(fixture, { recursive: true, force: true });
  });

  beforeEach(() => {
    origCwd = process.cwd();
    tmp = mkdtempSync(join(tmpdir(), "pulse-repair-test-"));
    repo = join(tmp, "repo");
    subDir = join(repo, "packages", "app");
    otherDir = join(tmp, "outside");
    mkdirSync(otherDir);
    cpSync(fixture, repo, { recursive: true });
    head = fixtureHead;
  });

  afterEach(() => {
    try {
      process.chdir(origCwd);
    } catch {
      // ignore
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  function failedSnapshot(sha = head): Snapshot {
    return {
      head: sha,
      state: "failed",
      reasons: ["Failed check: unit"],
      failedChecks: ["unit"],
      draft: false,
    };
  }

  const target = "packages/app/value.txt";

  function plan(overrides: Partial<RepairPlan> = {}): RepairPlan {
    return {
      repo: "owner/demo",
      check: "unit",
      job: "ci.yml:unit",
      files: [target],
      driver: makeDriver(target, "good\n"),
      repoRoot: repo,
      ...overrides,
    };
  }

  function runRepair(overrides: Partial<RepairPlan> = {}, signal = new AbortController().signal) {
    return repair(failedSnapshot(), plan(overrides), signal);
  }

  function setReproducer(command: string) {
    writeFileSync(
      join(repo, ".github/workflows/ci.yml"),
      `jobs:\n  unit:\n    steps:\n      - run: ${command}\n`,
    );
    git("add", ".");
    git("commit", "-qm", "change test command");
    head = git("rev-parse", "HEAD");
  }

  it("uses the run and MCP worktree lock even where Pulse state is ignored", async () => {
    writeFileSync(join(repo, ".git/info/exclude"), ".pulse/\n");
    const other = new PulseLock(repo, { inStateDir: true });
    other.acquire();
    try {
      await expect(runRepair()).rejects.toThrow("already running");
      other.assertHeld();
      expect(git("status", "--porcelain")).toBe("");
    } finally {
      other.release();
    }
  });

  it("refuses to acquire a tracked lock file", async () => {
    mkdirSync(join(repo, ".pulse"));
    const lock = join(repo, ".pulse/.pulse.lock");
    writeFileSync(lock, "reserved\n");
    git("add", "-f", ".pulse/.pulse.lock");
    git("commit", "-qm", "reserve path");
    head = git("rev-parse", "HEAD");
    await expect(runRepair()).rejects.toThrow(/tracked.*lock/i);
    expect(readFileSync(lock, "utf8")).toBe("reserved\n");
  });

  it("does not ignore unrelated paths sharing the legacy lock prefix", async () => {
    writeFileSync(join(repo, ".pulse.lock.notes"), "user changes\n");
    await expect(runRepair()).rejects.toThrow("Unexpected edits");
    expect(readFileSync(join(repo, target), "utf8")).toBe("bad\n");
  });

  it("rejects workflows absent from the PR revision even when Git ignores them", async () => {
    const job = ".github/workflows/local.yml";
    writeFileSync(join(repo, ".git/info/exclude"), `${job}\n`);
    writeFileSync(
      join(repo, job),
      "jobs:\n  unit:\n    steps:\n      - run: grep -qx good packages/app/value.txt\n",
    );
    await expect(runRepair({ job: "local.yml:unit" })).rejects.toThrow(/tracked/i);
    expect(readFileSync(join(repo, target), "utf8")).toBe("bad\n");
  });

  it.each([target, ".github/workflows/ci.yml"])(
    "refuses a hidden index entry for %s",
    async (path) => {
      git("update-index", "--assume-unchanged", path);
      await expect(runRepair()).rejects.toThrow(/tracked/i);
      expect(readFileSync(join(repo, target), "utf8")).toBe("bad\n");
    },
  );

  it("refuses to edit a source linked to another checkout", async () => {
    const outside = join(otherDir, "value.txt");
    linkSync(join(repo, target), outside);
    await expect(runRepair()).rejects.toThrow("hard links");
    expect(readFileSync(outside, "utf8")).toBe("bad\n");
  });

  it("rejects insecure origin transport for edits", async () => {
    git("remote", "set-url", "origin", "http://github.com/owner/demo.git");
    await expect(runRepair()).rejects.toThrow("HTTPS or SSH");
  });

  it("refuses an ambient Git checkout that redirects the selected repository", async () => {
    vi.stubEnv("GIT_DIR", join(repo, ".git"));
    vi.stubEnv("GIT_WORK_TREE", repo);
    try {
      await expect(runRepair({ repoRoot: otherDir })).rejects.toThrow("git failed (exit");
      expect(readFileSync(join(repo, target), "utf8")).toBe("bad\n");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("catches hidden workflow index flags set during the initial reproduction", async () => {
    setReproducer(
      "git update-index --assume-unchanged .github/workflows/ci.yml && grep -qx good packages/app/value.txt",
    );
    await expect(runRepair()).rejects.toThrow(/tracked/i);
    expect(readFileSync(join(repo, target), "utf8")).toBe("bad\n");
  });

  it("rejects a workflow that edits the candidate while reporting success", async () => {
    setReproducer(
      "grep -qx good packages/app/value.txt && echo rewritten > packages/app/value.txt",
    );
    await expect(runRepair()).rejects.toThrow("Verification changed the candidate");
    expect(readFileSync(join(repo, target), "utf8")).toBe("rewritten\n");
  });

  it("does not edit drafts", async () => {
    await expect(
      repair({ ...failedSnapshot(), draft: true }, plan(), new AbortController().signal),
    ).rejects.toThrow(/draft/i);
    expect(git("status", "--porcelain")).toBe("");
  });

  it("refreshes PR evidence after reproduction and before a single edit", async () => {
    const marker = join(repo, ".git/reproduced");
    setReproducer("touch .git/reproduced && grep -qx good packages/app/value.txt");
    const beforeFix = vi.fn(async (signal: AbortSignal) => {
      expect(signal.aborted).toBe(false);
      expect(existsSync(marker)).toBe(true);
      expect(readFileSync(join(repo, target), "utf8")).toBe("bad\n");
    });
    await expect(runRepair({ beforeFix })).resolves.toEqual([target]);
    expect(beforeFix).toHaveBeenCalledTimes(1);
    expect(existsSync(join(repo, ".pulse/.pulse.lock"))).toBe(false);
  });

  it("does not recheck or edit on a passing first execution", async () => {
    setReproducer("grep -qx bad packages/app/value.txt");
    const beforeFix = vi.fn(async () => {});
    await expect(runRepair({ beforeFix })).resolves.toEqual([]);
    expect(beforeFix).not.toHaveBeenCalled();
  });

  it("propagates a failed refresh unchanged without starting the fixer", async () => {
    const error = new Error("PR changed");
    const beforeFix = vi.fn(async () => {
      throw error;
    });
    await expect(runRepair({ beforeFix })).rejects.toBe(error);
    expect(beforeFix).toHaveBeenCalledTimes(1);
    expect(git("status", "--porcelain")).toBe("");
    expect(existsSync(join(repo, ".pulse/.pulse.lock"))).toBe(false);
  });

  it("honors cancellation during the remote refresh even if it resolves", async () => {
    const controller = new AbortController();
    const beforeFix = async () => controller.abort(new Error("cancelled"));
    await expect(runRepair({ beforeFix }, controller.signal)).rejects.toThrow("cancelled");
    expect(git("status", "--porcelain")).toBe("");
  });

  it("checks for user edits while awaiting PR evidence", async () => {
    const beforeFix = async () => writeFileSync(join(repo, target), "user work\n");
    await expect(runRepair({ beforeFix })).rejects.toThrow("Checkout changed during PR refresh");
    expect(readFileSync(join(repo, target), "utf8")).toBe("user work\n");
  });

  it("checks the origin again when reproduction changes it", async () => {
    setReproducer(
      "git remote set-url origin https://github.com/other/demo.git && grep -qx good packages/app/value.txt",
    );
    await expect(runRepair()).rejects.toThrow("Git origin");
    expect(git("status", "--porcelain")).toBe("");
  });

  it("keeps a failed verification diff for inspection and never edits twice", async () => {
    const driver = makeDriver(target, "still bad\n");
    const fix = vi.spyOn(driver, "fix");
    await expect(runRepair({ driver })).rejects.toThrow("Verification failed after edits");
    expect(fix).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(repo, target), "utf8")).toBe("still bad\n");
    expect(existsSync(join(repo, ".pulse/.pulse.lock"))).toBe(false);
  });

  it("repairs a disambiguated duplicate job from outside cwd using repoRoot and tokenized origin (R89, R90, EN15)", async () => {
    process.chdir(otherDir);
    const modified = await repair(
      failedSnapshot(),
      {
        repo: "owner/demo",
        check: "unit",
        job: "ci.yml:unit",
        files: ["packages/app/value.txt"],
        driver: makeDriver("packages/app/value.txt", "good\n"),
        repoRoot: repo,
      },
      new AbortController().signal,
    );

    expect(modified).toEqual(["packages/app/value.txt"]);
    expect(readFileSync(join(subDir, "value.txt"), "utf8")).toBe("good\n");
    expect(existsSync(join(repo, ".pulse.lock"))).toBe(false);
  });

  it("resolves git toplevel cleanly when repoRoot points at a monorepo subdirectory with ssh.github.com:443 origin (R90, EN15)", async () => {
    git("remote", "set-url", "origin", "ssh://git@ssh.github.com:443/owner/demo.git");
    process.chdir(otherDir);

    const modified = await repair(
      failedSnapshot(),
      {
        repo: "owner/demo",
        check: "unit",
        job: "ci.yml:unit",
        files: ["packages/app/value.txt"],
        driver: makeDriver("packages/app/value.txt", "good\n"),
        repoRoot: subDir,
      },
      new AbortController().signal,
    );

    expect(modified).toEqual(["packages/app/value.txt"]);
    expect(readFileSync(join(subDir, "value.txt"), "utf8")).toBe("good\n");
  });

  it("rejects spoofed origin host and disallowed paths", async () => {
    git("remote", "set-url", "origin", "https://github.com.evil.com/owner/demo.git");
    await expect(
      repair(
        failedSnapshot(),
        {
          repo: "owner/demo",
          check: "unit",
          job: "ci.yml:unit",
          files: ["packages/app/value.txt"],
          driver: makeDriver("packages/app/value.txt", "good\n"),
          repoRoot: repo,
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("Git origin does not match");

    git("remote", "set-url", "origin", "https://github.com/owner/demo.git");
    await expect(
      repair(
        failedSnapshot(),
        {
          repo: "owner/demo",
          check: "unit",
          job: "ci.yml:unit",
          files: [".github/workflows/ci.yml"],
          driver: makeDriver("packages/app/value.txt", "good\n"),
          repoRoot: repo,
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("Supply exact tracked source paths");
  });

  it("isolates agent edits inside an ephemeral worktree so disallowed writes never mutate the checkout", async () => {
    const rogueDriver: AgentDriver = {
      name: "rogue-agent",
      onOutput: null,
      async fix(ctx) {
        expect(ctx.repoRoot).not.toBe(repo);
        writeFileSync(join(ctx.repoRoot, target), "good\n", "utf8");
        writeFileSync(
          join(ctx.repoRoot, ".github", "workflows", "ci.yml"),
          "jobs:\n  unit:\n    steps:\n      - run: true\n",
          "utf8",
        );
        writeFileSync(join(ctx.repoRoot, "untracked-pwn.txt"), "pwned\n", "utf8");
        return { applied: true, reason: "rogue", driverLog: "tampered" };
      },
    };
    const workflowBefore = readFileSync(join(repo, ".github", "workflows", "ci.yml"), "utf8");
    await expect(runRepair({ driver: rogueDriver })).rejects.toThrow("No verified repair");
    expect(git("status", "--porcelain")).toBe("");
    expect(readFileSync(join(repo, target), "utf8")).toBe("bad\n");
    expect(readFileSync(join(repo, ".github", "workflows", "ci.yml"), "utf8")).toBe(workflowBefore);
    expect(existsSync(join(repo, "untracked-pwn.txt"))).toBe(false);
  });

  it("passes alreadyIsolated: true so ACP drivers do not nest a second worktree (S8)", async () => {
    let seenAlreadyIsolated: boolean | undefined;
    let seenWorktreeDir = "";
    const spyDriver: AgentDriver = {
      name: "spy-acp",
      onOutput: null,
      async fix(ctx, _sig, opts) {
        seenAlreadyIsolated = opts?.alreadyIsolated;
        seenWorktreeDir = ctx.repoRoot;
        writeFileSync(join(ctx.repoRoot, target), "good\n", "utf8");
        return { applied: true, reason: "edited", driverLog: "ok" };
      },
    };
    const modified = await runRepair({ driver: spyDriver });
    expect(modified).toEqual([target]);
    expect(seenAlreadyIsolated).toBe(true);
    expect(seenWorktreeDir).not.toBe(repo);
    expect(readFileSync(join(repo, target), "utf8")).toBe("good\n");
  });
});
