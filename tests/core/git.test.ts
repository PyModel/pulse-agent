// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { execSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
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
