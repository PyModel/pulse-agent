// SPDX-License-Identifier: MIT
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CIJob } from "../../src/core/models.js";
import type { AgentDriver } from "../../src/drivers/types.js";
import { matchesRepairJob, parseGitHubOrigin, repair } from "../../src/pr/repair.js";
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
  });
});

describe("repair integration: duplicate job IDs, repoRoot/monorepo subdir, and URL origins (R89, R90, EN15)", () => {
  let tmp: string;
  let repo: string;
  let subDir: string;
  let otherDir: string;
  let head: string;
  let origCwd: string;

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

  beforeEach(() => {
    origCwd = process.cwd();
    tmp = mkdtempSync(join(tmpdir(), "pulse-repair-test-"));
    repo = join(tmp, "repo");
    subDir = join(repo, "packages", "app");
    otherDir = join(tmp, "outside");
    mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
    mkdirSync(subDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });

    // Two workflows with the SAME job id `unit` to exercise disambiguateDuplicateJobs (R89).
    writeFileSync(
      join(repo, ".github", "workflows", "ci.yml"),
      "jobs:\n  unit:\n    steps:\n      - run: grep -qx good packages/app/value.txt\n",
    );
    writeFileSync(
      join(repo, ".github", "workflows", "extra.yml"),
      "jobs:\n  unit:\n    steps:\n      - run: echo extra\n",
    );
    writeFileSync(join(subDir, "value.txt"), "bad\n", "utf8");

    git("init", "-q");
    git(
      "remote",
      "add",
      "origin",
      "https://x-access-token:ghs_testtoken@github.com/owner/demo.git",
    );
    git("add", ".");
    git("commit", "-qm", "initial");
    head = git("rev-parse", "HEAD");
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
});
