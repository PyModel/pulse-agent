// SPDX-License-Identifier: MIT
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_MAX_TEXT_BYTES } from "../../src/core/fs-guard.js";
import { GateVerdictOutputSchema, PROTOCOL_SCHEMA_VERSION } from "../../src/core/protocol.js";
import { InputError, decide, validate } from "../../src/pr/gate-engine.js";
import { checkGate, evaluateOfflineGate } from "../../src/pr/gate.js";

const HEAD = "1".repeat(40);
const OLD = "2".repeat(40);
const EXAMPLE = JSON.parse(readFileSync("examples/gate-input.example.json", "utf8"));

function makeEvidence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base = structuredClone(EXAMPLE) as Record<string, unknown>;
  base.repo = "owner/demo";
  base.pr = 42;
  base.head_sha = HEAD;
  const signals = base.signals as Record<string, Record<string, unknown>>;
  for (const sig of Object.values(signals)) {
    sig.sha = HEAD;
  }
  return { ...base, ...overrides };
}

describe("pulse gate policy-chain path streams", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pulse-policy-"));
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "POLICY.md"), "# Root\n");
    writeFileSync(join(root, "src/POLICY.md"), "# Source\n");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function run(input: string | Buffer, ...args: string[]) {
    const result = spawnSync(
      process.execPath,
      ["dist/cli.js", "gate", "policy-chain", "--root", root, ...args],
      {
        input,
        encoding: "utf8",
        timeout: 4000,
      },
    );
    if (result.error) throw result.error;
    return result;
  }

  it("reads newline-delimited paths and preserves every nonempty NUL-delimited path", () => {
    const lines = run("src/a.ts\r\n\nnotes.txt\n");
    expect(lines.status, lines.stderr).toBe(0);
    expect(JSON.parse(lines.stdout).paths).toEqual({
      "src/a.ts": ["src/POLICY.md", "POLICY.md"],
      "notes.txt": ["POLICY.md"],
    });
    const names = run("src/café x\nname.ts\0 -name \0", "-z");
    expect(names.status, names.stderr).toBe(0);
    expect(JSON.parse(names.stdout).paths).toEqual({
      "src/café x\nname.ts": ["src/POLICY.md", "POLICY.md"],
      " -name ": ["POLICY.md"],
    });
  });

  it("does not silently switch an empty trusted ref to working tree policy", () => {
    const result = run("src/a.ts\0", "--ref", "", "-z");
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr).message).toContain("not a revision");
  });

  it("preserves a literal leading quote in a NUL-delimited policy path", () => {
    const dir = '"sub';
    mkdirSync(join(root, dir));
    writeFileSync(join(root, dir, "POLICY.md"), "# Nested\n");
    const result = run('"sub/file.ts\0', "-z");
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).paths).toEqual({
      '"sub/file.ts': ['"sub/POLICY.md', "POLICY.md"],
    });
  });

  it.each([
    ["\r\n", false, "path"],
    ["src/ok\0../outside\0", true, "outside"],
    ['"quoted"\n', false, "quoted by git"],
    ["src/ok\0other\0", false, "-z"],
  ] as const)("rejects invalid paths from stdin (%s)", (input, nul, message) => {
    const result = run(input, ...(nul ? ["-z"] : []));
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr).message).toContain(message);
  });

  it("rejects invalid UTF-8 before distinct names collapse to the same decoded path", () => {
    const result = run(Buffer.from([0x61, 0xff, 0, 0x61, 0xfe, 0]), "-z");
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr).message).toContain("UTF-8");
  });

  it("rejects oversized input before resolving any path", () => {
    const result = run("a".repeat(DEFAULT_MAX_TEXT_BYTES + 1), "-z");
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr).message).toContain("byte limit");
  });
});

describe("Gate engine input validation (R104)", () => {
  it.each([true, false, 1.5, "", Number.NaN, Number.POSITIVE_INFINITY, {}, []])(
    "rejects invalid pr value %o with InputError before schema serialization",
    (badPr) => {
      const data = makeEvidence({ pr: badPr });
      expect(validate(data)).toContain("pr: must be an integer, a non-empty string, or null");
      expect(() => decide(data)).toThrow(InputError);
      // JSON.stringify coerces NaN/Infinity to null (which is valid JSON null).
      if (typeof badPr !== "number" || Number.isFinite(badPr)) {
        expect(() => evaluateOfflineGate(JSON.stringify(data))).toThrow(InputError);
      }
    },
  );

  it.each([42, "42", null, undefined])(
    "accepts valid pr value %o matching GateVerdictOutputSchema",
    (goodPr) => {
      const data = makeEvidence();
      if (goodPr === undefined) Reflect.deleteProperty(data, "pr");
      else data.pr = goodPr;
      const verdict = decide(data);
      const parsed = GateVerdictOutputSchema.parse({
        schema_version: PROTOCOL_SCHEMA_VERSION,
        ...verdict,
      });
      expect(parsed.pr).toBe(goodPr === undefined ? null : goodPr);
    },
  );

  it("rejects non-string why at top-level, floor, and classifier levels with InputError", () => {
    const topBad = makeEvidence({ why: 123 });
    expect(validate(topBad)).toContain("why: must be a string");
    expect(() => decide(topBad)).toThrow(InputError);

    const floorBad = makeEvidence();
    ((floorBad.floors as Array<Record<string, unknown>>)[0] ?? {}).why = { nested: true };
    expect(validate(floorBad)).toContain("floors[billing].why: must be a string");
    expect(() => decide(floorBad)).toThrow(InputError);

    const classifierBad = makeEvidence();
    ((classifierBad.classifiers as Record<string, Record<string, unknown>>).risk ?? {}).why = [
      "not-a-string",
    ];
    expect(validate(classifierBad)).toContain("classifiers[risk].why: must be a string");
    expect(() => decide(classifierBad)).toThrow(InputError);
  });

  it("throws InputError on non-JSON input in evaluateOfflineGate", () => {
    expect(() => evaluateOfflineGate("{invalid")).toThrow(InputError);
  });
});

describe("checkGate atomic containment, case-insensitive repo identity, and GH_HOST (R34, R105, EN12)", () => {
  let tmp: string;
  let repoDir: string;
  let binDir: string;
  let origPath: string | undefined;
  let origGhHost: string | undefined;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "pulse-gate-test-"));
    repoDir = join(tmp, "repo");
    binDir = join(tmp, "bin");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    origPath = process.env.PATH;
    origGhHost = process.env.GH_HOST;
    process.env.PATH = `${binDir}:${origPath ?? ""}`;
    Reflect.deleteProperty(process.env, "GH_HOST");
  });

  afterEach(() => {
    if (origPath === undefined) Reflect.deleteProperty(process.env, "PATH");
    else process.env.PATH = origPath;
    if (origGhHost === undefined) Reflect.deleteProperty(process.env, "GH_HOST");
    else process.env.GH_HOST = origGhHost;
    rmSync(tmp, { recursive: true, force: true });
  });

  function installStubGh(body: string) {
    writeFileSync(join(binDir, "gh"), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  }

  it("compares data.repo case-insensitively and forwards GH_HOST cleanly (R105, EN12)", async () => {
    const ghLog = join(tmp, "gh-env.txt");
    installStubGh(`
printf '%s|%s' "$GH_HOST" "$GH_REPO" > ${JSON.stringify(ghLog)}
printf '{"headRefOid":"${HEAD}","isDraft":false,"reviews":[]}'
`);

    const evidencePath = join(repoDir, "evidence.json");
    writeFileSync(evidencePath, JSON.stringify(makeEvidence({ repo: "Owner/DEMO" })), "utf8");

    process.env.GH_HOST = "ghe.example.com";
    const verdict = await checkGate(
      { repo: "owner/demo", pr: 42 },
      HEAD,
      "evidence.json",
      new AbortController().signal,
      { root: repoDir },
    );
    expect(verdict.may_land).toBe(true);
    expect(verdict.head_sha).toBe(HEAD);
    expect(readFileSync(ghLog, "utf8")).toBe("ghe.example.com|ghe.example.com/owner/demo");
  });

  it("rejects non-string or mismatched repo identity (R105)", async () => {
    const badPath = join(repoDir, "bad-repo.json");
    writeFileSync(badPath, JSON.stringify(makeEvidence({ repo: 123 })), "utf8");
    await expect(
      checkGate({ repo: "owner/demo", pr: 42 }, HEAD, badPath, new AbortController().signal),
    ).rejects.toThrow("gate target mismatch");

    writeFileSync(badPath, JSON.stringify(makeEvidence({ repo: "other/demo" })), "utf8");
    await expect(
      checkGate({ repo: "owner/demo", pr: 42 }, HEAD, badPath, new AbortController().signal),
    ).rejects.toThrow("gate target mismatch");
  });

  it("rejects symlinks and out-of-root evidence paths atomically (R34)", async () => {
    const outsideFile = join(tmp, "outside.json");
    writeFileSync(outsideFile, JSON.stringify(makeEvidence()), "utf8");

    const linkInside = join(repoDir, "linked-evidence.json");
    symlinkSync(outsideFile, linkInside);

    // O_NOFOLLOW rejects symlink even without root option
    await expect(
      checkGate({ repo: "owner/demo", pr: 42 }, HEAD, linkInside, new AbortController().signal),
    ).rejects.toThrow();

    // Contained root rejects escaping relative path and symlink
    await expect(
      checkGate(
        { repo: "owner/demo", pr: 42 },
        HEAD,
        "../outside.json",
        new AbortController().signal,
        { root: repoDir },
      ),
    ).rejects.toThrow(/escapes/i);

    await expect(
      checkGate(
        { repo: "owner/demo", pr: 42 },
        HEAD,
        "linked-evidence.json",
        new AbortController().signal,
        { root: repoDir },
      ),
    ).rejects.toThrow();
  });

  it("rejects session approvals, stale approvals, waived signals, and draft GitHub state", async () => {
    installStubGh(`printf '{"headRefOid":"${HEAD}","isDraft":true,"reviews":[]}'`);
    const file = join(repoDir, "ev.json");

    // Session approval
    writeFileSync(
      file,
      JSON.stringify(makeEvidence({ approvals: [{ human: "owner", sha: HEAD, via: "session" }] })),
    );
    await expect(
      checkGate({ repo: "owner/demo", pr: 42 }, HEAD, file, new AbortController().signal),
    ).rejects.toThrow("unverified or stale approval");

    // Stale approval
    writeFileSync(
      file,
      JSON.stringify(makeEvidence({ approvals: [{ human: "owner", sha: OLD }] })),
    );
    await expect(
      checkGate({ repo: "owner/demo", pr: 42 }, HEAD, file, new AbortController().signal),
    ).rejects.toThrow("unverified or stale approval");

    // Draft GitHub PR
    writeFileSync(file, JSON.stringify(makeEvidence()));
    await expect(
      checkGate({ repo: "owner/demo", pr: 42 }, HEAD, file, new AbortController().signal),
    ).rejects.toThrow("draft or missing draft evidence");
  });
});
