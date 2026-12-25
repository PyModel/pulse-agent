// SPDX-License-Identifier: MIT
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertContainedDirectory,
  assertContainedRegularFile,
  isPathInsideRoot,
  readBoundedFile,
  readContainedRepoFile,
  resolveRealPathLexical,
  tryReadContainedRepoFile,
} from "../../src/core/fs-guard.js";

describe("fs-guard (R19, R33, R34, R35, EN4)", () => {
  let base: string;
  let repo: string;
  let outside: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "pulse-fsguard-"));
    repo = join(base, "repo");
    outside = join(base, "outside");
    mkdirSync(join(repo, "sub", "deep"), { recursive: true });
    mkdirSync(outside, { recursive: true });
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it("allows ..env and ..config.yml while blocking .. and ../ escapes (R33)", () => {
    const realRepo = realpathSync(repo);
    expect(isPathInsideRoot(realRepo, realRepo)).toBe(true);
    expect(isPathInsideRoot(realRepo, join(realRepo, "..env"))).toBe(true);
    expect(isPathInsideRoot(realRepo, join(realRepo, "..config.yml"))).toBe(true);
    expect(isPathInsideRoot(realRepo, join(realRepo, "sub", "..env"))).toBe(true);

    expect(isPathInsideRoot(realRepo, join(realRepo, ".."))).toBe(false);
    expect(isPathInsideRoot(realRepo, join(realRepo, "..", "etc", "passwd"))).toBe(false);
    expect(isPathInsideRoot(realRepo, `${realRepo}2/file.txt`)).toBe(false);
  });

  it("normalizes mixed POSIX/Windows separators and rethrows EACCES in resolveRealPathLexical (R35)", () => {
    const realRepo = realpathSync(repo);
    expect(resolveRealPathLexical(repo, "sub\\deep\\..\\file.txt")).toBe(
      join(realRepo, "sub", "file.txt"),
    );
    expect(() => resolveRealPathLexical(repo, "bad\0path")).toThrow(/null byte/);

    // Symlink followed by .. resolves symlink first
    symlinkSync(outside, join(repo, "escape"));
    const resolvedEscape = resolveRealPathLexical(repo, "escape/../secret.txt");
    expect(isPathInsideRoot(realRepo, resolvedEscape)).toBe(false);

    // Unreadable directory causes EACCES to propagate instead of being swallowed
    if (process.getuid && process.getuid() !== 0) {
      const locked = join(repo, "locked");
      mkdirSync(locked);
      writeFileSync(join(locked, "inside.txt"), "hi");
      chmodSync(locked, 0o000);
      try {
        expect(() => resolveRealPathLexical(repo, "locked/inside.txt")).toThrow(/EACCES|EPERM/);
      } finally {
        chmodSync(locked, 0o700);
      }
    }
  });

  it("assertContainedDirectory allows contained dirs and blocks escapes/files/symlinks (R19, EN4)", () => {
    const realRepo = realpathSync(repo);
    expect(assertContainedDirectory(repo, ".")).toBe(realRepo);
    expect(assertContainedDirectory(repo, "sub/deep")).toBe(join(realRepo, "sub", "deep"));

    symlinkSync(join(repo, "sub"), join(repo, "inner-link"));
    expect(assertContainedDirectory(repo, "inner-link")).toBe(join(realRepo, "sub"));

    symlinkSync(outside, join(repo, "escape-dir"));
    expect(() => assertContainedDirectory(repo, "escape-dir")).toThrow(/escapes/i);
    expect(() => assertContainedDirectory(repo, "../outside")).toThrow(/escapes/i);
    expect(() => assertContainedDirectory(repo, "escape-dir/../outside")).toThrow(/escapes/i);

    writeFileSync(join(repo, "regular.txt"), "not a dir");
    expect(() => assertContainedDirectory(repo, "regular.txt")).toThrow(/Expected directory/);
  });

  it("readBoundedFile rejects symlinks, directories, FIFOs without hanging, and oversized files (R34)", () => {
    const file = join(repo, "data.txt");
    writeFileSync(file, "0123456789");
    expect(readBoundedFile(file, 10)).toBe("0123456789");
    expect(() => readBoundedFile(file, 9)).toThrow(/exceeds 9 byte limit/);
    expect(readBoundedFile(file, 4, { truncate: true })).toBe("0123");

    const link = join(repo, "link.txt");
    symlinkSync(file, link);
    expect(() => readBoundedFile(link, 100)).toThrow();
    expect(() => readBoundedFile(join(repo, "sub"), 100)).toThrow(/Not a regular file|EISDIR/);

    const fifo = join(repo, "pipe.fifo");
    const mk = spawnSync("mkfifo", [fifo], { stdio: "ignore" });
    if (mk.status === 0) {
      const t0 = performance.now();
      expect(() => readBoundedFile(fifo, 1024)).toThrow(/Not a regular file/);
      expect(performance.now() - t0).toBeLessThan(1000);
    }
  });

  it("readContainedRepoFile & tryReadContainedRepoFile atomically enforce containment (R34, EN4)", () => {
    writeFileSync(join(repo, "..env"), "KEY=val\n");
    writeFileSync(join(outside, "secret.txt"), "top-secret");
    symlinkSync(join(outside, "secret.txt"), join(repo, "leak.txt"));

    expect(readContainedRepoFile(repo, "..env")).toBe("KEY=val\n");
    expect(tryReadContainedRepoFile(repo, "..env")).toBe("KEY=val\n");
    expect(() => readContainedRepoFile(repo, "leak.txt")).toThrow(/escapes/i);
    expect(() => readContainedRepoFile(repo, "../outside/secret.txt")).toThrow(/escapes/i);
    expect(tryReadContainedRepoFile(repo, "leak.txt")).toBeNull();
    expect(assertContainedRegularFile(repo, join(repo, "..env"))).toBe(
      join(realpathSync(repo), "..env"),
    );
  });
});
