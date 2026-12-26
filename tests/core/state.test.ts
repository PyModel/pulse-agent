// SPDX-License-Identifier: MIT
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkStateDirectory,
  readState,
  replaceState,
  syncParentDir,
} from "../../src/core/state.js";

describe("state (R52, R53)", () => {
  let tmp: string;
  let stateDir: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "pulse-state-"));
    stateDir = join(tmp, ".pulse");
    mkdirSync(stateDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("reads bounded state and rejects oversized files (R52)", () => {
    const file = join(stateDir, "data.json");
    replaceState(file, "1234567890");
    expect(readState(file, 10)).toBe("1234567890");
    expect(() => readState(file, 9)).toThrow(/exceeds 9 byte limit/);
    expect(readState(join(stateDir, "missing.json"))).toBeNull();
    expect(readState(join(tmp, "missing-dir", "data.json"))).toBeNull();
  });

  it("rejects symlinks, hardlinks, and symlinked state directories", () => {
    const target = join(tmp, "external.txt");
    writeFileSync(target, "outside");

    const symFile = join(stateDir, "sym.json");
    symlinkSync(target, symFile);
    expect(() => readState(symFile)).toThrow(/Unsafe Pulse state file/);

    const hardFile = join(stateDir, "hard.json");
    linkSync(target, hardFile);
    expect(() => readState(hardFile)).toThrow(/Unsafe Pulse state file/);

    const symDir = join(tmp, "symdir");
    symlinkSync(tmp, symDir);
    expect(() => checkStateDirectory(symDir)).toThrow(/Unsafe Pulse state directory/);
  });

  it("preserves primary error and cleans up temp file in replaceState (R52)", () => {
    const target = join(tmp, "external.txt");
    writeFileSync(target, "keep");
    const symFile = join(stateDir, "target.json");
    symlinkSync(target, symFile);

    expect(() => replaceState(symFile, "new")).toThrow(/Unsafe Pulse state file/);
    // No orphaned temp files left behind
    const leftover = readdirSync(stateDir).filter((name) => name.startsWith("target.json."));
    expect(leftover).toEqual([]);
  });

  it("syncParentDir flushes directory metadata cleanly (R53)", () => {
    const file = join(stateDir, "item.json");
    replaceState(file, '{"ok":true}\n');
    expect(() => syncParentDir(file)).not.toThrow();
    expect(readState(file)).toBe('{"ok":true}\n');
  });
});
