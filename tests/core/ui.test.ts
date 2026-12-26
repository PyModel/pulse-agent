// SPDX-License-Identifier: MIT
// Dedicated unit and regression test suite for UI modules (R107):
// format.ts, state.ts, renderer.ts, view.ts, run-ui.ts, plain-runner.ts.
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface MockChunk {
  __isChunk: true;
  text: string;
  fg?: string;
  bold?: boolean;
  dim?: boolean;
}

const mockOpenTui = vi.hoisted(() => {
  class StyledText {
    chunks: MockChunk[];
    constructor(chunks: MockChunk[]) {
      this.chunks = chunks;
    }
  }

  function toChunk(input: unknown, extra: Partial<MockChunk> = {}): MockChunk {
    if (input && typeof input === "object" && "__isChunk" in input) {
      return { ...(input as MockChunk), ...extra };
    }
    return { __isChunk: true, text: String(input), ...extra };
  }

  const bold = (input: unknown) => toChunk(input, { bold: true });
  const dim = (input: unknown) => toChunk(input, { dim: true });
  const fg = (color: string) => (input: unknown) => toChunk(input, { fg: color });
  const t = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const chunks: MockChunk[] = [];
    strings.forEach((str, i) => {
      if (str) chunks.push(toChunk(str));
      if (i < values.length) chunks.push(toChunk(values[i]));
    });
    return new StyledText(chunks);
  };

  class BoxRenderable {
    id: string;
    visible: boolean;
    children: unknown[] = [];
    options: Record<string, unknown>;
    constructor(_renderer: unknown, options: Record<string, unknown>) {
      this.id = String(options.id ?? "");
      this.visible = options.visible !== false;
      this.options = options;
    }
    add(child: unknown) {
      this.children.push(child);
    }
  }

  class TextRenderable {
    id: string;
    visible = true;
    content: StyledText | string;
    options: Record<string, unknown>;
    constructor(_renderer: unknown, options: Record<string, unknown>) {
      this.id = String(options.id ?? "");
      this.content = (options.content as StyledText | string) ?? "";
      this.options = options;
    }
  }

  class ASCIIFontRenderable {
    id: string;
    visible = true;
    text: string;
    font: string;
    color: unknown;
    options: Record<string, unknown>;
    constructor(_renderer: unknown, options: Record<string, unknown>) {
      this.id = String(options.id ?? "");
      this.text = String(options.text ?? "");
      this.font = String(options.font ?? "tiny");
      this.color = options.color;
      this.options = options;
    }
  }

  const state = {
    width: 100,
    height: 30,
    lastConfig: null as Record<string, unknown> | null,
    lastRenderer: null as MockRenderer | null,
    throwOnRender: false,
  };

  class MockRenderer {
    width: number;
    height: number;
    isDestroyed = false;
    root: BoxRenderable;
    keyInput = new EventEmitter();
    start = vi.fn();
    requestRender = vi.fn(() => {
      if (state.throwOnRender) throw new Error("TextBuffer destroyed");
    });
    destroy = vi.fn(() => {
      this.isDestroyed = true;
    });
    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
      this.root = new BoxRenderable(this, { id: "renderer-root" });
    }
  }

  const createCliRenderer = vi.fn(async (config: Record<string, unknown>) => {
    state.lastConfig = config;
    const renderer = new MockRenderer(state.width, state.height);
    state.lastRenderer = renderer;
    return renderer;
  });

  return {
    StyledText,
    bold,
    dim,
    fg,
    t,
    BoxRenderable,
    TextRenderable,
    ASCIIFontRenderable,
    createCliRenderer,
    state,
  };
});

vi.mock("@opentui/core", () => ({
  StyledText: mockOpenTui.StyledText,
  bold: mockOpenTui.bold,
  dim: mockOpenTui.dim,
  fg: mockOpenTui.fg,
  t: mockOpenTui.t,
  BoxRenderable: mockOpenTui.BoxRenderable,
  TextRenderable: mockOpenTui.TextRenderable,
  ASCIIFontRenderable: mockOpenTui.ASCIIFontRenderable,
  createCliRenderer: mockOpenTui.createCliRenderer,
}));

import { RunReport } from "../../src/core/models.js";
import {
  buildJobRow,
  buildPipelineText,
  cGreen,
  cRed,
  displayWidth,
  formatElapsed,
  pad,
  sanitizeUiText,
  styledLine,
  styledProgressBar,
} from "../../src/core/ui/format.js";
import {
  createPlainCallback,
  formatPlainErrorTail,
  formatPlainRunSummary,
  runPlainTextLoop,
  sanitizePlainText,
} from "../../src/core/ui/plain-runner.js";
import { RENDERER_CONFIG, createRenderer } from "../../src/core/ui/renderer.js";
import { PulseUI } from "../../src/core/ui/run-ui.js";
import { Spinner, TuiState } from "../../src/core/ui/state.js";
import {
  buildViewTree,
  selectBannerMode,
  updateRunView,
  updateWelcome,
} from "../../src/core/ui/view.js";
import { StubDriver, job } from "../helpers.js";

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (content && typeof content === "object" && "chunks" in content) {
    return ((content as { chunks: MockChunk[] }).chunks ?? []).map((c) => c.text).join("");
  }
  return "";
}

function contentChunks(content: unknown): MockChunk[] {
  if (content && typeof content === "object" && "chunks" in content) {
    return (content as { chunks: MockChunk[] }).chunks ?? [];
  }
  return [];
}

beforeEach(() => {
  mockOpenTui.state.width = 100;
  mockOpenTui.state.height = 30;
  mockOpenTui.state.lastConfig = null;
  mockOpenTui.state.lastRenderer = null;
  mockOpenTui.state.throwOnRender = false;
  mockOpenTui.createCliRenderer.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ui/format.ts (R54, R61, R62, R63)", () => {
  it("R54: clamps pct, width, and elapsed ms without throwing RangeError", () => {
    expect(contentText(styledProgressBar(-25, 10, cGreen))).toBe("\u2591".repeat(10));
    expect(contentText(styledProgressBar(150, 10, cGreen))).toBe("\u2588".repeat(10));
    expect(contentText(styledProgressBar(Number.NaN, 10, cGreen))).toBe("\u2591".repeat(10));
    expect(contentText(styledProgressBar(50, -5, cGreen))).toBe("");
    expect(contentText(styledProgressBar(50, Number.NaN, cGreen))).toBe("");
    expect(contentText(styledProgressBar(50, 4.9, cGreen))).toHaveLength(4);

    expect(contentText(styledLine(-10))).toBe("");
    expect(contentText(styledLine(0))).toBe("");
    expect(contentText(styledLine(Number.NaN))).toBe("");
    expect(contentText(styledLine(5.8))).toBe("\u2500".repeat(5));

    expect(formatElapsed(-5000)).toBe("0.0s");
    expect(formatElapsed(Number.NaN)).toBe("0.0s");
    expect(formatElapsed(Number.POSITIVE_INFINITY)).toBe("0.0s");
    expect(formatElapsed(1250)).toBe("1.2s");
    expect(formatElapsed(65400)).toBe("1:05.4");
  });

  it("R63: displayWidth and pad handle CJK wide chars, emoji surrogate pairs, and combining marks", () => {
    expect(displayWidth("abc")).toBe(3);
    expect(displayWidth("\u30c6\u30b9\u30c8")).toBe(6);
    expect(displayWidth("\ud83e\uddea")).toBe(2);
    expect(displayWidth("e\u0301")).toBe(1);
    expect(displayWidth("\u0301\uFE0F\u200D")).toBe(0);

    // "テスト" (width 6) padded to 10 adds 4 spaces (visual width 10, not 13)
    const paddedWide = pad("\u30c6\u30b9\u30c8", 10);
    expect(paddedWide).toBe("\u30c6\u30b9\u30c8    ");
    expect(displayWidth(paddedWide)).toBe(10);

    // Odd-column truncation stops before exceeding target and pads cleanly to exact width
    const truncWide = pad("\u30c6\u30b9\u30c8", 5);
    expect(truncWide).toBe("\u30c6\u30b9 ");
    expect(displayWidth(truncWide)).toBe(5);

    // Surrogate pair emoji never splits into lone surrogates
    const emoji1 = pad("\ud83e\uddeatest", 1);
    expect(emoji1).toBe(" ");
    expect(hasLoneSurrogate(emoji1)).toBe(false);
    const emoji3 = pad("\ud83e\uddea\ud83e\uddea", 3);
    expect(emoji3).toBe("\ud83e\uddea ");
    expect(hasLoneSurrogate(emoji3)).toBe(false);
    expect(displayWidth(emoji3)).toBe(3);

    // Combining mark stays attached to base glyph
    const combining = pad("e\u0301x", 2);
    expect(combining).toBe("e\u0301x");
    expect(displayWidth(combining)).toBe(2);

    // Clamps invalid pad widths
    expect(pad("hello", -3)).toBe("");
    expect(pad("hello", 0)).toBe("");
    expect(pad("hello", Number.NaN)).toBe("");
  });

  it("R62: sanitizeUiText strips OSC, CSI, and C0 controls except newline/tab and redacts secrets", () => {
    const esc = String.fromCharCode(0x1b);
    const bel = String.fromCharCode(0x07);
    const raw = [
      `${esc}[31mERR${esc}[0m ${esc}]0;evil-title${bel}${esc}]52;c;Y2xpcA==${esc}\\`,
      `Authorization: Bearer ${esc}[1mtok_secret_xyz${esc}[0m\r\n`,
      "line2\tcol2\u0000\u0008 token=ghp_0123456789abcdef012345",
    ].join("");
    const clean = sanitizeUiText(raw);
    expect(clean).not.toContain(esc);
    expect(clean).not.toContain(bel);
    expect(clean).not.toContain("\u0000");
    expect(clean).not.toContain("\r");
    expect(clean).not.toContain("evil-title");
    expect(clean).not.toContain("tok_secret_xyz");
    expect(clean).not.toContain("ghp_0123456789abcdef012345");
    expect(clean).toContain("ERR");
    expect(clean).toContain("line2\tcol2");
    expect(clean).toContain("\n");
    expect(clean).toContain("[redacted]");
  });

  it("R61/EN11: buildPipelineText adapts to narrow widths and buildJobRow supports dynamic widths", () => {
    const full = contentText(buildPipelineText(3, 100));
    expect(full).toContain("[ Execute ]");
    const compact = contentText(buildPipelineText(3, 60));
    expect(compact).toBe(
      "Detect\u2192Parse\u2192Classify\u2192Execute\u2192Fix\u2192Commit\u2192Done",
    );
    expect(displayWidth(compact)).toBeLessThanOrEqual(60);
    const ultra = contentText(buildPipelineText(3, 36));
    expect(ultra).toBe("Step 4/7: Execute");
    expect(displayWidth(ultra)).toBeLessThanOrEqual(36);

    const row = buildJobRow(
      {
        name: "very-long-job-name",
        stage: "integration",
        status: "passed",
        skipReason: null,
        startTime: 0,
        duration: 1.2,
        attempts: 1,
        maxAttempts: 1,
        errorLog: "",
      },
      "*",
      12,
      8,
    );
    const rowText = contentText(row);
    expect(rowText).toContain("very-long-jo");
    expect(rowText).toContain("integrat");

    const noStageRow = buildJobRow(
      {
        name: "unit",
        stage: "integration",
        status: "passed",
        skipReason: null,
        startTime: 0,
        duration: 0.5,
        attempts: 1,
        maxAttempts: 1,
        errorLog: "",
      },
      "*",
      10,
      0,
    );
    expect(contentText(noStageRow)).not.toContain("integration");
  });
});

describe("ui/state.ts (R50, R54, R58, R59)", () => {
  it("R50: driverStarted prefers jobNames array for comma-containing job names", () => {
    const tui = new TuiState();
    tui.initJobs([job("test (ubuntu, 24)"), job("ubuntu"), job("24")]);
    tui.driverStarted("test (ubuntu, 24)", "claude", ["test (ubuntu, 24)"]);

    expect(tui.state.jobs.find((j) => j.name === "test (ubuntu, 24)")?.status).toBe("fixing");
    expect(tui.state.jobs.find((j) => j.name === "ubuntu")?.status).toBe("pending");
    expect(tui.state.jobs.find((j) => j.name === "24")?.status).toBe("pending");

    // Fallback without jobNames matches exact job name before comma splitting
    const tui2 = new TuiState();
    tui2.initJobs([job("test (ubuntu, 24)"), job("24")]);
    tui2.driverStarted("test (ubuntu, 24)", "claude");
    expect(tui2.state.jobs.find((j) => j.name === "test (ubuntu, 24)")?.status).toBe("fixing");
    expect(tui2.state.jobs.find((j) => j.name === "24")?.status).toBe("pending");
  });

  it("R54: computes positive monotonic elapsed/duration when Date.now steps backward", () => {
    let perfMs = 10_000;
    let wallMs = 1_700_000_000_000;
    vi.spyOn(performance, "now").mockImplementation(() => perfMs);
    vi.spyOn(Date, "now").mockImplementation(() => wallMs);

    const tui = new TuiState();
    tui.initJobs([job("lint")]);
    tui.jobStarted("lint", 1, 2);

    // Wall clock jumps backward 1 hour (NTP step); monotonic clock advances 2.5s
    wallMs -= 3_600_000;
    perfMs += 2_500;

    tui.jobFinished("lint", {
      name: "lint",
      status: "passed",
      attempts: 1,
      driver: null,
      errorLog: "",
      skipReason: null,
      filesModified: false,
    });
    tui.markDone(
      new RunReport([
        {
          name: "lint",
          status: "passed",
          attempts: 1,
          driver: null,
          errorLog: "",
          skipReason: null,
          filesModified: false,
        },
      ]),
      null,
      false,
    );

    expect(tui.state.jobs[0]?.duration).toBeCloseTo(2.5, 2);
    expect(tui.state.lastReport?.elapsed).toBeCloseTo(2.5, 2);
  });

  it("R58: clears fixing state and resets pipelineStep to 3 when attempt 2+ starts", () => {
    const tui = new TuiState();
    tui.initJobs([job("lint")]);
    tui.jobStarted("lint", 1, 3);
    tui.driverStarted("lint", "claude", ["lint"]);
    expect(tui.state.fixing).not.toBeNull();
    expect(tui.pipelineStep).toBe(4);

    tui.jobStarted("lint", 2, 3);
    expect(tui.state.fixing).toBeNull();
    expect(tui.pipelineStep).toBe(3);
  });

  it("R59: increments runCount in initJobs (Run #1 during first run, Run #2 during second)", () => {
    const tui = new TuiState();
    expect(tui.state.runCount).toBe(0);

    tui.initJobs([job("lint")]);
    expect(tui.state.runCount).toBe(1);
    tui.markDone(new RunReport(), null, false);
    expect(tui.state.runCount).toBe(1);

    tui.initJobs([job("lint")]);
    expect(tui.state.runCount).toBe(2);
    tui.markDone(new RunReport(), null, false);
    expect(tui.state.runCount).toBe(2);
  });

  it("Spinner ticks frames cleanly", () => {
    const sp = new Spinner();
    const first = sp.frame;
    sp.tick();
    expect(sp.frame).not.toBe(first);
  });
});

describe("ui/renderer.ts (R56)", () => {
  it("R56: configures exitSignals: [] and exitOnCtrlC: false", async () => {
    expect(RENDERER_CONFIG.exitSignals).toEqual([]);
    expect(RENDERER_CONFIG.exitOnCtrlC).toBe(false);

    const { root } = await createRenderer();
    expect(mockOpenTui.state.lastConfig?.exitSignals).toEqual([]);
    expect(mockOpenTui.state.lastConfig?.exitOnCtrlC).toBe(false);
    expect(mockOpenTui.state.lastRenderer?.root.children).toContain(root);
  });
});

describe("ui/view.ts (R54, R59, R60, R61, R62, R63, EN11)", () => {
  it("R63: selects block banner for >=50 cols, tiny for 24-49 cols, and plain bold text for <24 cols", async () => {
    expect(selectBannerMode(80)).toBe("block");
    expect(selectBannerMode(50)).toBe("block");
    expect(selectBannerMode(49)).toBe("tiny");
    expect(selectBannerMode(24)).toBe("tiny");
    expect(selectBannerMode(23)).toBe("plain");

    mockOpenTui.state.width = 60;
    const vWide = await buildViewTree("claude", "org/repo");
    expect(vWide.welcomeLogo).toBeInstanceOf(mockOpenTui.ASCIIFontRenderable);
    expect((vWide.welcomeLogo as { font: string }).font).toBe("block");

    mockOpenTui.state.width = 36;
    const vMid = await buildViewTree("claude", "org/repo");
    expect(vMid.welcomeLogo).toBeInstanceOf(mockOpenTui.ASCIIFontRenderable);
    expect((vMid.welcomeLogo as { font: string }).font).toBe("tiny");

    mockOpenTui.state.width = 20;
    const vTiny = await buildViewTree("claude", "org/repo");
    expect(vTiny.welcomeLogo).toBeInstanceOf(mockOpenTui.TextRenderable);
    expect(contentText((vTiny.welcomeLogo as { content: unknown }).content)).toBe("PULSE");
    expect(vTiny.runLogo).toBeInstanceOf(mockOpenTui.TextRenderable);
  });

  it("R59 & R62: keeps driver output lines with arrows/dividers and sanitizes ANSI + secrets", async () => {
    const view = await buildViewTree("claude", "org/repo");
    const tui = new TuiState();
    const spinner = new Spinner();
    const esc = String.fromCharCode(0x1b);
    tui.initJobs([job("lint")]);
    tui.driverStarted("lint", "claude", ["lint"]);
    tui.driverLogUpdate(
      "lint",
      [
        "a \u2192 b transition",
        "\u2500\u2500\u2500 section \u2500\u2500\u2500",
        "PULSE - info message",
        `${esc}[31mAuthorization: Bearer super_secret_tok${esc}[0m`,
      ].join("\n"),
    );

    updateRunView(view, tui, "claude", "org/repo", spinner);
    const driverOut = contentText(view.runDriver.content);
    expect(view.runDriver.visible).toBe(true);
    expect(driverOut).toContain("a \u2192 b transition");
    expect(driverOut).toContain("\u2500\u2500\u2500 section \u2500\u2500\u2500");
    expect(driverOut).toContain("PULSE - info message");
    expect(driverOut).not.toContain(esc);
    expect(driverOut).not.toContain("super_secret_tok");
    expect(driverOut).toContain("[redacted]");
  });

  it("R60: renders red commit failed when reason is commit_failed even if commitSha is present", async () => {
    const view = await buildViewTree("claude", "org/repo");
    const tui = new TuiState();
    const spinner = new Spinner();
    tui.initJobs([job("lint")]);
    tui.markDone(
      new RunReport([
        {
          name: "lint",
          status: "passed",
          attempts: 2,
          driver: null,
          errorLog: "",
          skipReason: null,
          filesModified: true,
        },
      ]),
      "deadbeef12345678",
      false,
      "commit_failed",
    );

    updateRunView(view, tui, "claude", "org/repo", spinner);
    const commitText = contentText(view.runCommit.content);
    const commitChunks = contentChunks(view.runCommit.content);
    expect(view.runCommit.visible).toBe(true);
    expect(commitText).toContain("commit failed");
    expect(commitText).not.toContain("committed ");
    expect(commitChunks.some((c) => c.fg === cRed)).toBe(true);
    expect(commitChunks.some((c) => c.fg === cGreen)).toBe(false);
  });

  it("R61/R62/EN11: bounds job rows and error lines on small terminals with (+N more) and redacts errors", async () => {
    mockOpenTui.state.width = 44;
    mockOpenTui.state.height = 18;
    const view = await buildViewTree("claude", "org/repo");
    const tui = new TuiState();
    const spinner = new Spinner();
    const esc = String.fromCharCode(0x1b);

    const manyJobs = Array.from({ length: 15 }, (_, i) => job(`job-${i + 1}`));
    tui.initJobs(manyJobs);
    tui.jobFinished("job-1", {
      name: "job-1",
      status: "escalated",
      attempts: 1,
      driver: null,
      errorLog: Array.from(
        { length: 20 },
        (_, i) => `${esc}[31mError line ${i + 1} ghp_0123456789abcdef012345${esc}[0m`,
      ).join("\n"),
      skipReason: null,
      filesModified: false,
    });
    tui.markDone(
      new RunReport(
        manyJobs.map((j, idx) => ({
          name: j.name,
          status: idx === 0 ? "escalated" : "passed",
          attempts: 1,
          driver: null,
          errorLog: idx === 0 ? "err" : "",
          skipReason: null,
          filesModified: false,
        })),
      ),
      null,
      false,
      "run_failed",
    );

    updateRunView(view, tui, "claude", "org/repo", spinner);

    const jobsText = contentText(view.runJobs.content);
    expect(jobsText).toContain("... (+");
    expect(jobsText).toContain("more)");

    const errorsText = contentText(view.runErrors.content);
    expect(view.runErrors.visible).toBe(true);
    expect(errorsText).toContain("... (+");
    expect(errorsText).not.toContain(esc);
    expect(errorsText).not.toContain("ghp_0123456789abcdef012345");
    expect(errorsText).toContain("[redacted]");

    // Compact pipeline on 44-col width (w = 40 < 48)
    expect(contentText(view.runPipeline.content)).toBe("Step 7/7: Done");

    // Welcome screen also sanitizes notice and uses compact pipeline
    tui.notice = `${esc}[33mNotice token=secret12345678${esc}[0m`;
    updateWelcome(view, tui, spinner);
    expect(contentText(view.welcomeNotice.content)).not.toContain(esc);
    expect(contentText(view.welcomeNotice.content)).not.toContain("secret12345678");
  });
});

describe("ui/run-ui.ts (R18, R50, R56, R57, R59, EN11)", () => {
  it("R59: strips trailing slashes from repo display name", async () => {
    const ui = new PulseUI("claude", "/Users/dev/my-project///", () => {});
    await ui.start();
    const renderer = mockOpenTui.state.lastRenderer;
    expect(renderer).not.toBeNull();
    ui.initJobs([job("lint")]);
    const rootBox = renderer?.root.children[0] as { children: Array<{ children: unknown[] }> };
    const runBox = rootBox.children[1];
    const runInfo = runBox?.children[1] as { content: unknown };
    expect(contentText(runInfo.content)).toContain("dev/my-project");
    ui.stop();
  });

  it("R57/EN11: uses single active timer, pauses on markDone (0 idle ticks), restarts on initJobs/setLoading", async () => {
    vi.useFakeTimers();
    const ui = new PulseUI("claude", "/tmp/org/repo", () => {});
    await ui.start();
    const renderer = mockOpenTui.state.lastRenderer;
    expect(renderer).not.toBeNull();
    renderer?.requestRender.mockClear();

    // Active while in welcome phase: 100ms timer ticks ~3 times in 350ms (single timer, not two)
    vi.advanceTimersByTime(350);
    expect(renderer?.requestRender).toHaveBeenCalledTimes(3);

    // Transition to done stops timer -> 0 idle ticks over 5 seconds
    ui.markDone(new RunReport(), null, false);
    renderer?.requestRender.mockClear();
    vi.advanceTimersByTime(5_000);
    expect(renderer?.requestRender).toHaveBeenCalledTimes(0);

    // setLoading restarts timer
    ui.setLoading("Selecting jobs...", 2);
    renderer?.requestRender.mockClear();
    vi.advanceTimersByTime(250);
    expect(renderer?.requestRender).toHaveBeenCalledTimes(2);

    // markDone pauses again, initJobs restarts again
    ui.markDone(new RunReport(), null, false);
    renderer?.requestRender.mockClear();
    vi.advanceTimersByTime(1_000);
    expect(renderer?.requestRender).toHaveBeenCalledTimes(0);

    ui.initJobs([job("lint")]);
    renderer?.requestRender.mockClear();
    vi.advanceTimersByTime(250);
    expect(renderer?.requestRender).toHaveBeenCalledTimes(2);

    ui.stop();
    renderer?.requestRender.mockClear();
    vi.advanceTimersByTime(1_000);
    expect(renderer?.requestRender).toHaveBeenCalledTimes(0);
  });

  it("R56: guards refresh after renderer destroy and ignores late render exceptions", async () => {
    const ui = new PulseUI("claude", "/tmp/org/repo", () => {});
    await ui.start();
    const renderer = mockOpenTui.state.lastRenderer;
    expect(renderer).not.toBeNull();
    if (!renderer) throw new Error("expected renderer");

    renderer.isDestroyed = true;
    renderer.requestRender.mockClear();
    expect(() => ui.setNotice("late notice")).not.toThrow();
    expect(renderer.requestRender).not.toHaveBeenCalled();

    // Even if renderer throws mid-refresh during concurrent teardown, no unhandled exception escapes
    renderer.isDestroyed = false;
    mockOpenTui.state.throwOnRender = true;
    expect(() => ui.setNotice("race notice")).not.toThrow();

    ui.stop();
  });

  it("R50 & R18: forwards jobNames in callback.driverStarted and resolves quit on stdin end/close", async () => {
    const ui = new PulseUI("claude", "/tmp/org/repo", () => {});
    await ui.start();
    ui.initJobs([job("test (ubuntu, 24)"), job("24")]);
    ui.callback.driverStarted("test (ubuntu, 24)", "claude", ["test (ubuntu, 24)"]);

    const renderer = mockOpenTui.state.lastRenderer;
    const rootBox = renderer?.root.children[0] as { children: Array<{ children: unknown[] }> };
    const runJobs = rootBox.children[1]?.children[3] as { content: unknown };
    const jobsText = contentText(runJobs.content);
    expect(jobsText).toContain("FIX");
    expect(jobsText).toContain("test (ubuntu, 24)");

    // R18: non-TTY stdin end resolves waitForRerun as "quit"
    const origIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    try {
      const waitPromise = ui.waitForRerun();
      process.stdin.emit("end");
      expect(await waitPromise).toBe("quit");
    } finally {
      Object.defineProperty(process.stdin, "isTTY", { value: origIsTTY, configurable: true });
    }

    ui.stop();
  });
});

describe("ui/plain-runner.ts (R55, R60, R62, R64, EN10)", () => {
  it("contains zero @opentui/core, bun:ffi, or OpenTUI module imports", () => {
    const src = readFileSync(resolve("src/core/ui/plain-runner.ts"), "utf8");
    expect(src).not.toMatch(/(?:from|import\s*\()\s*["'](@opentui\/core|bun:ffi)["']/);
    expect(src).not.toMatch(/(?:from|import\s*\()\s*["']\.\/(format|view|renderer|run-ui)\.js["']/);
  });

  it("R55/R62/EN10: prints redacted, ANSI-stripped error tail capped at 15 lines / 1500 chars", () => {
    const esc = String.fromCharCode(0x1b);
    const lines = Array.from(
      { length: 25 },
      (_, i) => `${esc}[31mline-${i + 1} Bearer secret_abc_${i}${esc}[0m`,
    );
    const tail = formatPlainErrorTail(lines.join("\n"));
    const tailLines = tail.split("\n");
    expect(tailLines).toHaveLength(15);
    expect(tailLines[0]).toContain("line-11");
    expect(tailLines[14]).toContain("line-25");
    expect(tail).not.toContain(esc);
    expect(tail).not.toContain("secret_abc_");
    expect(tail).toContain("[redacted]");

    const huge = "x".repeat(3_000);
    expect(formatPlainErrorTail(huge).length).toBeLessThanOrEqual(1_500);

    expect(sanitizePlainText(`${esc}]0;title\u0007hello\u0000`)).toBe("hello");

    let captured = "";
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      captured += String(chunk);
      return true;
    });
    const cb = createPlainCallback();
    cb.jobFinished("unit", {
      name: "unit",
      status: "escalated",
      attempts: 1,
      driver: null,
      errorLog: `${esc}[31mAssertionError: bad token=ghp_0123456789abcdef012345${esc}[0m\n`,
      skipReason: null,
      filesModified: false,
    });
    writeSpy.mockRestore();

    expect(captured).toContain("FAIL  unit");
    expect(captured).toContain("AssertionError: bad");
    expect(captured).not.toContain(esc);
    expect(captured).not.toContain("ghp_0123456789abcdef012345");
    expect(captured).toContain("[redacted]");
  });

  it("R60/R55/EN10: checks commit_failed before sha and includes delivery status in run summary", () => {
    expect(
      formatPlainRunSummary({
        report: { overallStatus: "passed" },
        sha: "deadbeef1234",
        pushed: false,
        reason: "commit_failed",
      }),
    ).toBe("pulse run: PASSED (commit_failed)");

    expect(
      formatPlainRunSummary({
        report: { overallStatus: "passed" },
        sha: "abcdef123456",
        pushed: true,
        reason: "ok",
      }),
    ).toBe("pulse run: PASSED (commit abcdef12, pushed)");

    expect(
      formatPlainRunSummary({
        report: { overallStatus: "passed" },
        sha: "abcdef123456",
        pushed: false,
        reason: "push_failed",
      }),
    ).toBe("pulse run: PASSED (commit abcdef12, push_failed)");

    expect(
      formatPlainRunSummary({
        report: { overallStatus: "passed" },
        sha: null,
        pushed: false,
        reason: "dirty_pre_run",
      }),
    ).toBe("pulse run: PASSED (dirty_pre_run)");
  });

  it("R64: captures watch baseline AFTER executeAttempt so in-run edits do not self-trigger Run #2", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pulse-plain-watch-"));
    writeFileSync(join(tmp, "app.ts"), "export const v = 1;\n");
    const controller = new AbortController();
    let runs = 0;
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const driver = new StubDriver();
      const jobs = [job("lint")];
      const loopPromise = runPlainTextLoop(tmp, driver, jobs, false, controller.signal, null, {
        agent: "stub",
        maxAttempts: 2,
        failFast: false,
        watch: true,
        debounce: 0,
        selectJobs: async (j) => j,
        parseJobs: async () => jobs,
        executeAttempt: async () => {
          runs++;
          // Simulate --watch-fix or CI artifact written during the run
          writeFileSync(join(tmp, "generated-during-run.txt"), `run-${runs}\n`);
          return {
            report: new RunReport([
              {
                name: "lint",
                status: "passed",
                attempts: 1,
                driver: null,
                errorLog: "",
                skipReason: null,
                filesModified: true,
              },
            ]),
            sha: null,
            pushed: false,
            reason: "ok",
            exitCode: 0,
          };
        },
      });

      // Wait longer than watcher's 1s poll interval: in-run write must NOT trigger Run #2
      await new Promise((r) => setTimeout(r, 1_300));
      expect(runs).toBe(1);

      // Abort cleanly while still idle waiting for real post-run changes
      controller.abort();
      expect(await loopPromise).toBe(130);
    } finally {
      writeSpy.mockRestore();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
