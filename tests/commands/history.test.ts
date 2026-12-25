// SPDX-License-Identifier: MIT
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PULSE_LOGO,
  findLatestAgent,
  formatRelative,
  runHistoryCommand,
  shouldUseAnsiColor,
} from "../../src/commands/history.js";
import { type HistoryEntry, recordRun } from "../../src/core/history.js";
import { RunReport } from "../../src/core/models.js";

function mkEntry(overrides: Partial<HistoryEntry>): HistoryEntry {
  return {
    v: 1,
    job: "lint",
    status: "passed",
    agent: "claude",
    attempts: 1,
    errorFirstLine: null,
    branch: "main",
    commitSha: null,
    runs: 1,
    firstAt: "2026-01-01T00:00:00.000Z",
    lastAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("commands/history (R100, R107, EN16)", () => {
  let tmp: string;
  let captured: string;
  let origWrite: typeof process.stdout.write;
  let origNoColor: string | undefined;
  let origForceColor: string | undefined;

  beforeEach(() => {
    tmp = join(tmpdir(), `pulse-hist-cmd-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tmp, { recursive: true });
    captured = "";
    origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;
    origNoColor = process.env.NO_COLOR;
    origForceColor = process.env.FORCE_COLOR;
  });

  afterEach(() => {
    process.stdout.write = origWrite;
    if (origNoColor === undefined) Reflect.deleteProperty(process.env, "NO_COLOR");
    else process.env.NO_COLOR = origNoColor;
    if (origForceColor === undefined) Reflect.deleteProperty(process.env, "FORCE_COLOR");
    else process.env.FORCE_COLOR = origForceColor;
    rmSync(tmp, { recursive: true, force: true });
  });

  it("renders a valid 3-row PULSE banner (not garbled COSSC glyphs)", () => {
    expect(PULSE_LOGO).toHaveLength(3);
    // Each row has 5 distinct 3-char letters separated by spaces (P U L S E)
    for (const row of PULSE_LOGO) {
      expect(row.length).toBe(19);
    }
    // P has a vertical stem at column 0 and open bottom-right; U has hollow center at row 0
    expect(PULSE_LOGO[0]).toBe("█▀█ █ █ █   █▀▀ █▀▀");
    expect(PULSE_LOGO[2]).toBe("▀   ▀▀▀ ▀▀▀ ▀▀▀ ▀▀▀");
  });

  it("picks latestAgent by max lastAt rather than alphabetical job order (R100)", () => {
    const entries: HistoryEntry[] = [
      mkEntry({ job: "aaa-older", agent: "claude", lastAt: "2026-01-01T10:00:00.000Z" }),
      mkEntry({ job: "zzz-newest", agent: "codex", lastAt: "2026-01-02T15:30:00.000Z" }),
      mkEntry({ job: "mmm-mid", agent: "opencode", lastAt: "2026-01-02T08:00:00.000Z" }),
      mkEntry({ job: "yyy-null", agent: null, lastAt: "2026-01-03T00:00:00.000Z" }),
    ];
    expect(findLatestAgent(entries)).toBe("codex");
    expect(findLatestAgent([])).toBeNull();
  });

  it("clamps formatRelative to >= 0s ago on clock skew and invalid timestamps (R100)", () => {
    const ref = Date.parse("2026-01-01T00:00:00.000Z");
    expect(formatRelative("2026-01-01T00:00:15.000Z", ref)).toBe("0s ago");
    expect(formatRelative("not-a-date", ref)).toBe("0s ago");
    expect(formatRelative("2025-12-31T23:59:30.000Z", ref)).toBe("30s ago");
    expect(formatRelative("2025-12-31T23:55:00.000Z", ref)).toBe("5m ago");
    expect(formatRelative("2025-12-31T22:00:00.000Z", ref)).toBe("2h ago");
    expect(formatRelative("2025-12-29T00:00:00.000Z", ref)).toBe("3d ago");
  });

  it("respects NO_COLOR, FORCE_COLOR, and TTY gating (EN16)", () => {
    expect(shouldUseAnsiColor({ NO_COLOR: "1", FORCE_COLOR: "1" }, true)).toBe(false);
    expect(shouldUseAnsiColor({ FORCE_COLOR: "1" }, false)).toBe(true);
    expect(shouldUseAnsiColor({}, false)).toBe(false);
    expect(shouldUseAnsiColor({}, true)).toBe(true);
  });

  it("outputs plain ANSI-free text when NO_COLOR is set and valid JSON in json mode", async () => {
    recordRun(
      new RunReport(
        [
          {
            name: "alpha",
            status: "passed",
            attempts: 1,
            driver: null,
            errorLog: "",
            skipReason: null,
            filesModified: false,
          },
        ],
        "claude",
      ),
      {
        repoRoot: tmp,
        agent: "claude",
        snap: { branch: "main" },
        commitSha: null,
        now: () => new Date("2026-01-01T01:00:00.000Z"),
      },
    );
    recordRun(
      new RunReport(
        [
          {
            name: "zebra",
            status: "passed",
            attempts: 2,
            driver: "codex",
            errorLog: "",
            skipReason: null,
            filesModified: true,
          },
        ],
        "codex",
      ),
      {
        repoRoot: tmp,
        agent: "codex",
        snap: { branch: "main" },
        commitSha: "deadbeef1234",
        now: () => new Date("2026-01-01T02:00:00.000Z"),
      },
    );

    process.env.NO_COLOR = "1";
    const textCode = await runHistoryCommand({ repo: tmp, limit: 50, output: "text" });
    expect(textCode).toBe(0);
    expect(captured).not.toContain("\x1b[");
    expect(captured).toContain("Agent: codex");
    expect(captured).toContain("alpha");
    expect(captured).toContain("zebra");
    expect(captured).toContain("deadbeef");

    captured = "";
    const jsonCode = await runHistoryCommand({ repo: tmp, limit: 50, output: "json" });
    expect(jsonCode).toBe(0);
    const parsed = JSON.parse(captured);
    expect(parsed.schema_version).toBe(1);
    expect(parsed.ongoing).toHaveLength(2);
  });

  it("returns exit code 2 for invalid repo, limit, or output format", async () => {
    expect(await runHistoryCommand({ repo: tmp, limit: 50, output: "xml" })).toBe(2);
    expect(await runHistoryCommand({ repo: tmp, limit: 0, output: "json" })).toBe(2);
    expect(await runHistoryCommand({ repo: join(tmp, "missing"), limit: 10, output: "json" })).toBe(
      2,
    );
  });
});
