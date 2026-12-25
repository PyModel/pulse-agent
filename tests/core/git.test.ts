// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { execSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureFiles, commit, pulseStateIgnored, push, snapshot } from "../../src/core/git.js";

function git(args: string, cwd: string) {
  execSync(`git ${args}`, {
    cwd,
    stdio: "ignore",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@test.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@test.com",
    },
  });
}

describe("git snapshot", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = join(tmpdir(), `pulse-git-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tmp, { recursive: true });
    git("init", tmp);
    git("checkout -b main", tmp);
    git("config user.email test@test.com", tmp);
    git("config user.name test", tmp);
    writeFileSync(join(tmp, "file.txt"), "initial");
    git("add .", tmp);
    git("commit -m init", tmp);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("detects clean working tree", () => {
    const snap = snapshot(tmp);
    expect(snap.clean).toBe(true);
    expect(snap.branch).toBe("main");
  });

  it("requires both cache and lock exclusions and rejects tracked state", () => {
    expect(pulseStateIgnored(tmp)).toBe(false);
    writeFileSync(join(tmp, ".gitignore"), ".pulse/\n.pulse.lock\n");
    expect(pulseStateIgnored(tmp)).toBe(true);
    writeFileSync(join(tmp, ".pulse.lock"), "user");
    git("add -f .pulse.lock", tmp);
    expect(pulseStateIgnored(tmp)).toBe(false);
  });
  it("detects dirty working tree", () => {
    writeFileSync(join(tmp, "file.txt"), "modified");
    const snap = snapshot(tmp);
    expect(snap.clean).toBe(false);
  });

  it("detects branch name", () => {
    git("checkout -b feature/test", tmp);
    const snap = snapshot(tmp);
    expect(snap.branch).toBe("feature/test");
  });

  it("reports no remote when none configured", () => {
    const snap = snapshot(tmp);
    expect(snap.hasRemote).toBe(false);
    expect(snap.ahead).toBe(0);
  });
});

describe("git commit", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = join(tmpdir(), `pulse-git-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tmp, { recursive: true });
    git("init", tmp);
    git("checkout -b main", tmp);
    git("config user.email test@test.com", tmp);
    git("config user.name test", tmp);
    writeFileSync(join(tmp, "file.txt"), "initial");
    git("add .", tmp);
    git("commit -m init", tmp);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("commits with fix(pulse) message", () => {
    writeFileSync(join(tmp, "file.txt"), "fixed");
    const result = commit(tmp, ["lint", "test"], ["file.txt"]);
    expect(result.ok).toBe(true);
    expect(result.message).toBe("fix(pulse): lint, test");
    expect(result.sha.length).toBeGreaterThan(0);
    expect(result.reason).toBe("ok");
  });

  it("returns ok=false when nothing to commit", () => {
    const result = commit(tmp, ["lint"], ["file.txt"]);
    expect(result.ok).toBe(false);
    expect(result.message).toBe("no changes to commit");
    expect(result.reason).toBe("nothing_staged");
  });

  it("stages and commits new (untracked) files", () => {
    writeFileSync(join(tmp, "brand-new.ts"), "export const x = 1;");
    const result = commit(tmp, ["test"], ["brand-new.ts"]);
    expect(result.ok).toBe(true);
    expect(result.reason).toBe("ok");
    const tracked = execSync("git ls-files brand-new.ts", { cwd: tmp }).toString().trim();
    expect(tracked).toBe("brand-new.ts");
  });

  it("stages deletions", () => {
    rmSync(join(tmp, "file.txt"));
    const result = commit(tmp, ["cleanup"], ["file.txt"]);
    expect(result.ok).toBe(true);
    const tracked = execSync("git ls-files file.txt", { cwd: tmp }).toString().trim();
    expect(tracked).toBe("");
  });

  it("rejects extra edits outside the approved paths", () => {
    const before = snapshot(tmp);
    writeFileSync(join(tmp, "file.txt"), "fixed");
    writeFileSync(join(tmp, "unrelated.txt"), "another writer");
    const result = commit(tmp, ["test"], ["file.txt"], before);
    expect(result.ok).toBe(false);
    expect(execSync("git diff --cached --name-only", { cwd: tmp }).toString()).toBe("");
  });

  it("refuses a branch switch before committing", () => {
    const before = snapshot(tmp);
    git("checkout -b changed", tmp);
    writeFileSync(join(tmp, "file.txt"), "fixed");
    expect(commit(tmp, ["test"], ["file.txt"], before).ok).toBe(false);
  });

  it("never commits a pre-staged change", () => {
    writeFileSync(join(tmp, "file.txt"), "other");
    git("add file.txt", tmp);
    expect(commit(tmp, ["test"], ["file.txt"]).ok).toBe(false);
    expect(execSync("git diff --cached --name-only", { cwd: tmp }).toString().trim()).toBe(
      "file.txt",
    );
  });

  it("refuses to stage files edited after verification started", () => {
    const before = snapshot(tmp);
    writeFileSync(join(tmp, "file.txt"), "verified");
    const verified = captureFiles(tmp, ["file.txt"]);
    writeFileSync(join(tmp, "file.txt"), "modified");
    expect(commit(tmp, ["test"], ["file.txt"], before, verified).ok).toBe(false);
    expect(execSync("git diff --cached --name-only", { cwd: tmp }).toString()).toBe("");
  });
  it("detects changed bytes introduced by a pre-commit hook", () => {
    const hooks = join(tmp, ".git", "pulse-test-hooks");
    mkdirSync(hooks);
    git("config core.hooksPath .git/pulse-test-hooks", tmp);
    writeFileSync(
      join(hooks, "pre-commit"),
      "#!/bin/sh\nprintf unexpected > file.txt\ngit add file.txt\n",
      { mode: 0o755 },
    );
    const before = snapshot(tmp);
    writeFileSync(join(tmp, "file.txt"), "verified");
    const result = commit(tmp, ["test"], ["file.txt"], before);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("verified");
  });
  it("respects .gitignore", () => {
    writeFileSync(join(tmp, ".gitignore"), "dist/\n");
    git("add .gitignore", tmp);
    git("commit -m add-ignore", tmp);
    mkdirSync(join(tmp, "dist"), { recursive: true });
    writeFileSync(join(tmp, "dist", "bundle.js"), "ignored");
    writeFileSync(join(tmp, "tracked.ts"), "kept");
    const result = commit(tmp, ["build"], ["tracked.ts"]);
    expect(result.ok).toBe(true);
    const tracked = execSync("git ls-files", { cwd: tmp }).toString();
    expect(tracked).not.toContain("dist/bundle.js");
    expect(tracked).toContain("tracked.ts");
  });
});

describe("git push", () => {
  let tmp: string;
  let remote: string;

  beforeEach(() => {
    tmp = join(tmpdir(), `pulse-push-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    remote = join(tmpdir(), `pulse-remote-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tmp, { recursive: true });
    mkdirSync(remote, { recursive: true });
    git("init --bare", remote);
    git("init", tmp);
    git("checkout -b main", tmp);
    git("config user.email test@test.com", tmp);
    git("config user.name test", tmp);
    writeFileSync(join(tmp, "file.txt"), "initial");
    git("add .", tmp);
    git("commit -m init", tmp);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(remote, { recursive: true, force: true });
  });

  it("fails when no remote is configured at all", () => {
    const result = push(tmp);
    expect(result.ok).toBe(false);
    expect(result.error.length).toBeGreaterThan(0);
  });

  it("sets upstream and pushes when remote added but no upstream set", () => {
    git(`remote add origin ${remote}`, tmp);
    const result = push(tmp);
    expect(result.ok).toBe(true);
    expect(result.error).toBe("");
  });

  it("pins the verified commit to a tracked non-default branch", () => {
    git(`remote add origin ${remote}`, tmp);
    git("push -u origin main", tmp);
    git("symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main", tmp);
    git("checkout -b fix/test", tmp);
    git("push -u origin fix/test", tmp);
    const before = snapshot(tmp);
    writeFileSync(join(tmp, "file.txt"), "fixed");
    const result = commit(tmp, ["test"], ["file.txt"], before);
    expect(result.ok).toBe(true);
    expect(push(tmp, { before, sha: before.head ?? "" }).ok).toBe(false);
    expect(push(tmp, { before, sha: result.sha }).ok).toBe(true);
    expect(execSync("git rev-parse refs/heads/fix/test", { cwd: remote }).toString().trim()).toBe(
      result.sha,
    );
  });

  it("pushes via tracked upstream", () => {
    git(`remote add origin ${remote}`, tmp);
    git("push -u origin main", tmp);
    writeFileSync(join(tmp, "file.txt"), "more");
    git("add .", tmp);
    git("commit -m followup", tmp);
    const result = push(tmp);
    expect(result.ok).toBe(true);
  });
});

describe("git hardening regressions (R36, R37, R38, R39, R40, R41, EN15)", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = join(tmpdir(), `pulse-git-hard-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tmp, { recursive: true });
    git("init", tmp);
    git("checkout -b main", tmp);
    git("config user.email test@test.com", tmp);
    git("config user.name test", tmp);
    writeFileSync(join(tmp, "file.txt"), "initial\n");
    git("add .", tmp);
    git("commit -m init", tmp);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("resolves git toplevel accurately when invoked from a monorepo subdirectory (R36, EN15)", () => {
    const pkgDir = join(tmp, "packages", "app");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, "index.ts"), "export const a = 1;\n");
    git("add .", tmp);
    git("commit -m add-pkg", tmp);

    const before = snapshot(pkgDir);
    writeFileSync(join(pkgDir, "index.ts"), "export const a = 2;\n");
    const verified = captureFiles(pkgDir, ["packages/app/index.ts"]);
    const result = commit(pkgDir, ["app-test"], ["packages/app/index.ts"], before, verified);
    expect(result.ok).toBe(true);
    expect(result.sha.length).toBeGreaterThan(0);
  });

  it("handles .gitattributes text=auto CRLF files and core.fileMode=false cleanly (R37, EN15)", () => {
    writeFileSync(join(tmp, ".gitattributes"), "* text=auto\n");
    writeFileSync(join(tmp, "crlf.txt"), "line1\r\nline2\r\n");
    git("add .gitattributes crlf.txt", tmp);
    git("commit -m add-attrs", tmp);

    const before = snapshot(tmp);
    writeFileSync(join(tmp, "crlf.txt"), "line1\r\nupdated\r\n");
    const verified = captureFiles(tmp, ["crlf.txt"]);
    const res = commit(tmp, ["crlf"], ["crlf.txt"], before, verified);
    expect(res.ok).toBe(true);

    // core.fileMode=false preserves index mode bit instead of failing on disk chmod mismatch
    git("config core.fileMode false", tmp);
    const beforeMode = snapshot(tmp);
    writeFileSync(join(tmp, "file.txt"), "mode-updated\n");
    chmodSync(join(tmp, "file.txt"), 0o755);
    const verifiedMode = captureFiles(tmp, ["file.txt"]);
    const resMode = commit(tmp, ["mode"], ["file.txt"], beforeMode, verifiedMode);
    expect(resMode.ok).toBe(true);
  });

  it("returns structured commit_failed instead of throwing on invalid or symlinked fix paths (R38)", () => {
    writeFileSync(join(tmp, "file.txt"), "edited\n");
    const badEscape = commit(tmp, ["test"], ["../outside.txt"]);
    expect(badEscape.ok).toBe(false);
    expect(badEscape.reason).toBe("commit_failed");

    symlinkSync(join(tmp, "file.txt"), join(tmp, "link.txt"));
    const badSym = commit(tmp, ["test"], ["link.txt"]);
    expect(badSym.ok).toBe(false);
    expect(badSym.reason).toBe("commit_failed");
  });

  it("checks negated .pulse/ exclusions in pulseStateIgnored (R39)", () => {
    writeFileSync(join(tmp, ".gitignore"), ".pulse/*\n!.pulse/.pulse.lock\n/.pulse.lock\n");
    expect(pulseStateIgnored(tmp)).toBe(false);

    writeFileSync(join(tmp, ".gitignore"), ".pulse/*\n!.pulse/history-head.json\n.pulse.lock\n");
    expect(pulseStateIgnored(tmp)).toBe(false);

    writeFileSync(join(tmp, ".gitignore"), ".pulse/*\n.pulse.lock\n");
    expect(pulseStateIgnored(tmp)).toBe(true);
  });

  it("ignores inherited hostile GIT_DIR/GIT_WORK_TREE env vars (R40)", () => {
    const prevGitDir = process.env.GIT_DIR;
    const prevWorkTree = process.env.GIT_WORK_TREE;
    process.env.GIT_DIR = "/nonexistent/fake.git";
    process.env.GIT_WORK_TREE = "/nonexistent/fake-wt";
    try {
      const snap = snapshot(tmp);
      expect(snap.clean).toBe(true);
      expect(snap.branch).toBe("main");
    } finally {
      if (prevGitDir === undefined) Reflect.deleteProperty(process.env, "GIT_DIR");
      else process.env.GIT_DIR = prevGitDir;
      if (prevWorkTree === undefined) Reflect.deleteProperty(process.env, "GIT_WORK_TREE");
      else process.env.GIT_WORK_TREE = prevWorkTree;
    }
  });

  it("avoids interactive GPG hang when commit.gpgsign=true is configured (R41)", () => {
    const fakeGpg = join(tmp, "fake-gpg.sh");
    writeFileSync(fakeGpg, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
    git("config commit.gpgsign true", tmp);
    git(`config gpg.program "${fakeGpg}"`, tmp);
    writeFileSync(join(tmp, ".gitignore"), "fake-gpg.sh\n");
    git("add .gitignore", tmp);
    git("commit --no-gpg-sign -m ignore-fake-gpg", tmp);

    const t0 = performance.now();
    writeFileSync(join(tmp, "file.txt"), "fixed-without-gpg-hang\n");
    const res = commit(tmp, ["test"], ["file.txt"]);
    expect(res.ok).toBe(true);
    expect(performance.now() - t0).toBeLessThan(5000);
  });
});
