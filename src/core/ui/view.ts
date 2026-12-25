// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import type { CliRenderer } from "@opentui/core";
import {
  ASCIIFontRenderable,
  BoxRenderable,
  StyledText,
  TextRenderable,
  bold,
  dim,
  fg,
  t,
} from "@opentui/core";
import { VERSION } from "../../version.js";
import {
  buildJobRow,
  buildPipelineText,
  buildStatusText,
  cBlue,
  cCyan,
  cGreen,
  cOrange,
  cPurple,
  cRed,
  commitSkipMessage,
  displayWidth,
  formatElapsed,
  pad,
  sanitizeUiText,
  styledLine,
  styledProgressBar,
} from "./format.js";
import { createRenderer } from "./renderer.js";
import type { AppState, Spinner, TuiState } from "./state.js";

export interface ViewTree {
  renderer: CliRenderer;
  root: BoxRenderable;
  welcomeBox: BoxRenderable;
  welcomeLogo: ASCIIFontRenderable | TextRenderable;
  welcomeTagline: TextRenderable;
  welcomeStats: TextRenderable;
  welcomePipeline: TextRenderable;
  welcomeLoading: TextRenderable;
  welcomeNotice: TextRenderable;
  runBox: BoxRenderable;
  runLogo: ASCIIFontRenderable | TextRenderable;
  runInfo: TextRenderable;
  runProgress: TextRenderable;
  runJobs: TextRenderable;
  runDriver: TextRenderable;
  runErrors: TextRenderable;
  runCommit: TextRenderable;
  runPipeline: TextRenderable;
  runFooter: TextRenderable;
}

export function selectBannerMode(cols: number): "block" | "tiny" | "plain" {
  if (cols >= 50) return "block";
  if (cols >= 24) return "tiny";
  return "plain";
}

function safeDimensions(renderer: CliRenderer): { cols: number; rows: number } {
  const cols = Number.isFinite(renderer.width) && renderer.width > 0 ? renderer.width : 80;
  const rows = Number.isFinite(renderer.height) && renderer.height > 0 ? renderer.height : 24;
  return { cols, rows };
}

function computeColumnWidths(w: number): { nameWidth: number; stageWidth: number } {
  if (w >= 68) return { nameWidth: 24, stageWidth: 18 };
  if (w >= 48) {
    const nameWidth = Math.max(12, Math.floor((w - 22) * 0.6));
    const stageWidth = Math.max(8, w - 22 - nameWidth);
    return { nameWidth, stageWidth };
  }
  if (w >= 32) {
    const nameWidth = Math.max(10, Math.floor((w - 14) * 0.65));
    const stageWidth = Math.max(6, w - 14 - nameWidth);
    return { nameWidth, stageWidth };
  }
  return { nameWidth: Math.max(8, w - 10), stageWidth: 0 };
}

function createBannerNode(
  renderer: CliRenderer,
  id: string,
  mode: "block" | "tiny" | "plain",
  color: string | string[],
  centered: boolean,
): ASCIIFontRenderable | TextRenderable {
  if (mode === "plain") {
    return new TextRenderable(renderer, {
      id,
      content: t`${fg(cCyan)(bold("PULSE"))}`,
      ...(centered ? { alignSelf: "center" as const } : {}),
    });
  }
  return new ASCIIFontRenderable(renderer, {
    id,
    text: "PULSE",
    font: mode,
    color,
  });
}

export async function buildViewTree(agent: string, repo: string): Promise<ViewTree> {
  const { root, renderer } = await createRenderer();
  const { cols } = safeDimensions(renderer);
  const safeAgent = sanitizeUiText(agent);
  const safeRepo = sanitizeUiText(repo);

  const welcomeBox = new BoxRenderable(renderer, {
    id: "welcome",
    flexDirection: "column",
    flexGrow: 1,
    alignItems: "center",
    justifyContent: "center",
    visible: true,
  });
  root.add(welcomeBox);

  const welcomeLogo = createBannerNode(
    renderer,
    "welcome-logo",
    selectBannerMode(cols),
    [cCyan, cBlue],
    true,
  );
  welcomeBox.add(welcomeLogo);

  const welcomeTagline = new TextRenderable(renderer, {
    id: "welcome-tagline",
    content: t`${bold("Run your CI jobs locally. Fix failures with AI.")}`,
    alignSelf: "center",
  });
  welcomeBox.add(welcomeTagline);

  const welcomeStats = new TextRenderable(renderer, {
    id: "welcome-stats",
    content: t`${fg(cBlue)(bold("Agent"))} ${dim(safeAgent)}   ${fg(cCyan)("\u00b7")}   ${fg(cCyan)(bold("Repo"))} ${dim(safeRepo)}   ${fg(cCyan)("\u00b7")}   ${fg(cPurple)(bold(`v${VERSION}`))}`,
    alignSelf: "center",
    marginTop: 1,
  });
  welcomeBox.add(welcomeStats);

  const welcomePipeline = new TextRenderable(renderer, {
    id: "welcome-pipeline",
    content: "",
    alignSelf: "center",
    marginTop: 2,
  });
  welcomeBox.add(welcomePipeline);

  const welcomeLoading = new TextRenderable(renderer, {
    id: "welcome-loading",
    content: "",
    alignSelf: "center",
    marginTop: 1,
    live: true,
  });
  welcomeBox.add(welcomeLoading);

  const welcomeNotice = new TextRenderable(renderer, {
    id: "welcome-notice",
    content: "",
    alignSelf: "center",
    marginTop: 1,
  });
  welcomeBox.add(welcomeNotice);

  const runBox = new BoxRenderable(renderer, {
    id: "run",
    flexDirection: "column",
    flexGrow: 1,
    visible: false,
    paddingLeft: 2,
    paddingRight: 2,
  });
  root.add(runBox);

  const runLogo = createBannerNode(
    renderer,
    "run-logo",
    cols >= 24 ? "tiny" : "plain",
    cCyan,
    false,
  );
  runBox.add(runLogo);

  const runInfo = new TextRenderable(renderer, { id: "run-info", content: "", marginTop: 1 });
  runBox.add(runInfo);

  const runProgress = new TextRenderable(renderer, {
    id: "run-progress",
    content: "",
    marginTop: 1,
    live: true,
  });
  runBox.add(runProgress);

  const runJobs = new TextRenderable(renderer, {
    id: "run-jobs",
    content: "",
    marginTop: 1,
    wrapMode: "none",
  });
  runBox.add(runJobs);

  const runDriver = new TextRenderable(renderer, {
    id: "run-driver",
    content: "",
    wrapMode: "char",
  });
  runBox.add(runDriver);

  const runErrors = new TextRenderable(renderer, {
    id: "run-errors",
    content: "",
    wrapMode: "char",
  });
  runBox.add(runErrors);

  const runCommit = new TextRenderable(renderer, { id: "run-commit", content: "" });
  runBox.add(runCommit);

  const runPipeline = new TextRenderable(renderer, {
    id: "run-pipeline",
    content: "",
    marginTop: 1,
    alignSelf: "center",
  });
  runBox.add(runPipeline);

  const runFooter = new TextRenderable(renderer, { id: "run-footer", content: "", marginTop: 1 });
  runBox.add(runFooter);

  return {
    renderer,
    root,
    welcomeBox,
    welcomeLogo,
    welcomeTagline,
    welcomeStats,
    welcomePipeline,
    welcomeLoading,
    welcomeNotice,
    runBox,
    runLogo,
    runInfo,
    runProgress,
    runJobs,
    runDriver,
    runErrors,
    runCommit,
    runPipeline,
    runFooter,
  };
}

export function updateWelcome(view: ViewTree, tuiState: TuiState, spinner: Spinner): void {
  const { cols } = safeDimensions(view.renderer);
  const w = Math.max(20, cols - 4);
  if (view.welcomeLogo instanceof ASCIIFontRenderable) {
    const mode = selectBannerMode(cols);
    if (mode === "block" || mode === "tiny") {
      if (view.welcomeLogo.font !== mode) view.welcomeLogo.font = mode;
    }
  }
  view.welcomePipeline.content = buildPipelineText(tuiState.pipelineStep, w);
  view.welcomeLoading.content = t`${fg(cCyan)(spinner.frame)}  ${dim(sanitizeUiText(tuiState.loadingMsg))}`;
  view.welcomeNotice.content = tuiState.notice
    ? t`${fg(cOrange)("\u26a0")}  ${fg(cOrange)(sanitizeUiText(tuiState.notice))}`
    : "";
}

export function updateRunView(
  view: ViewTree,
  tuiState: TuiState,
  agent: string,
  repo: string,
  spinner: Spinner,
): void {
  const state = tuiState.state;
  const { cols, rows } = safeDimensions(view.renderer);
  const w = Math.max(20, cols - 4);
  const barW = Math.max(8, Math.min(w - 22, 60));

  const runnable = state.jobs.filter((j) => j.status !== "skipped");
  const skipped = state.jobs.filter((j) => j.status === "skipped");
  const done = runnable.filter((j) =>
    ["passed", "escalated", "failed", "not_run"].includes(j.status),
  ).length;
  const running = runnable.filter((j) => ["running", "fixing"].includes(j.status)).length;
  const isRunning = state.phase === "running";
  const isDone = state.phase === "done";
  const allPassed = isDone && state.lastReport?.overallStatus === "passed";

  const ms = Math.max(0, performance.now() - state.startTime);
  const pct = isDone
    ? 100
    : Math.round(
        Math.min(
          ((done + running * 0.5) / (runnable.length || 1)) * 100 + Math.min(ms / 1000, 10),
          99,
        ),
      );
  const barColor = allPassed ? cGreen : isDone ? cRed : cBlue;

  updateRunHeader(
    view,
    state,
    agent,
    repo,
    spinner,
    runnable.length,
    skipped.length,
    done,
    pct,
    barW,
    barColor,
    ms,
    isRunning,
    isDone,
  );
  updateJobsTable(view, state, runnable, skipped, spinner, w, rows, isDone);
  updateDriverPanel(view, state, spinner, rows);
  updateErrorPanel(view, state, isDone, rows);
  updateCommitPanel(view, state, isDone);
  view.runPipeline.content = buildPipelineText(tuiState.pipelineStep, w);
  updateFooter(view, state, w, isRunning, isDone, allPassed);
}

function updateRunHeader(
  view: ViewTree,
  state: AppState,
  agent: string,
  repo: string,
  spinner: Spinner,
  runnableCount: number,
  skippedCount: number,
  done: number,
  pct: number,
  barW: number,
  barColor: string,
  ms: number,
  isRunning: boolean,
  isDone: boolean,
): void {
  const infoChunks = [
    dim("Agent: "),
    fg(cBlue)(bold(sanitizeUiText(agent))),
    dim("  "),
    dim("Repo: "),
    fg(cCyan)(bold(sanitizeUiText(repo))),
  ];
  if (state.runCount > 0) infoChunks.push(dim("  Run: "), fg(cPurple)(`#${state.runCount}`));
  infoChunks.push(dim("  Jobs: "), fg(cCyan)(String(runnableCount)));
  if (skippedCount > 0) infoChunks.push(dim("  Skipped: "), dim(String(skippedCount)));
  view.runInfo.content = new StyledText(infoChunks);

  const progressChunks = [
    styledProgressBar(pct, barW, barColor),
    new StyledText([dim(` ${done}/${runnableCount} `), dim(`${pct}%`)]),
  ];
  if (isRunning) {
    progressChunks.push(
      new StyledText([fg(cCyan)(` ${spinner.frame} `), fg(cCyan)(formatElapsed(ms))]),
    );
  }
  if (isDone && state.lastReport) {
    progressChunks.push(
      new StyledText([dim(` ${Math.max(0, state.lastReport.elapsed).toFixed(1)}s`)]),
    );
  }
  view.runProgress.content = new StyledText(
    progressChunks.flatMap((st) => (st instanceof StyledText ? st.chunks : [])),
  );
}

function updateJobsTable(
  view: ViewTree,
  state: AppState,
  runnable: AppState["jobs"],
  skipped: AppState["jobs"],
  spinner: Spinner,
  w: number,
  rows: number,
  isDone: boolean,
): void {
  const { nameWidth, stageWidth } = computeColumnWidths(w);
  const hasErrors =
    isDone &&
    state.jobs.some((j) => (j.status === "escalated" || j.status === "failed") && j.errorLog);
  const reservedExtra =
    state.fixing || hasErrors ? Math.min(8, Math.max(3, Math.floor(rows * 0.3))) : 0;
  const maxJobRows = Math.max(2, rows - 14 - reservedExtra);

  const headerChunks: ReturnType<typeof bold>[] = [
    fg(cBlue)(bold(pad("STATUS", 8))),
    fg(cBlue)(bold(pad("JOB", nameWidth))),
  ];
  if (stageWidth > 0) headerChunks.push(fg(cBlue)(bold(pad("STAGE", stageWidth))));
  headerChunks.push({ __isChunk: true as const, text: "  " }, fg(cBlue)(bold("INFO")));

  const totalJobs = runnable.length + skipped.length;
  let visibleRunnable = runnable;
  let visibleSkipped = skipped;
  let hiddenJobs = 0;
  if (totalJobs > maxJobRows) {
    const budget = Math.max(1, maxJobRows - 1);
    visibleRunnable = runnable.slice(0, budget);
    const remaining = Math.max(0, budget - visibleRunnable.length);
    visibleSkipped = skipped.slice(0, remaining);
    hiddenJobs = totalJobs - visibleRunnable.length - visibleSkipped.length;
  }

  const jobLines: StyledText[] = [
    styledLine(w),
    new StyledText(headerChunks),
    styledLine(w),
    ...visibleRunnable.map((j) => buildJobRow(j, spinner.frame, nameWidth, stageWidth)),
  ];
  if (visibleSkipped.length > 0) {
    jobLines.push(
      styledLine(w),
      ...visibleSkipped.map((j) => buildJobRow(j, spinner.frame, nameWidth, stageWidth)),
    );
  }
  if (hiddenJobs > 0) {
    jobLines.push(new StyledText([dim(`... (+${hiddenJobs} more)`)]));
  }
  jobLines.push(styledLine(w));
  view.runJobs.content = new StyledText(
    jobLines.flatMap((st, i) => {
      const chunks = [...st.chunks];
      if (i < jobLines.length - 1) chunks.push({ __isChunk: true as const, text: "\n" });
      return chunks;
    }),
  );
}

function updateDriverPanel(view: ViewTree, state: AppState, spinner: Spinner, rows: number): void {
  if (!state.fixing) {
    view.runDriver.visible = false;
    return;
  }
  const logRows = Math.max(2, Math.min(12, Math.floor(rows * 0.35)));
  const driverChunks: ReturnType<typeof bold>[] = [
    fg(cPurple)(spinner.frame),
    fg(cPurple)(bold(` ${sanitizeUiText(state.fixing.label)}`)),
    dim("  fixing with "),
    fg(cBlue)(bold(sanitizeUiText(state.fixing.driver))),
    { __isChunk: true as const, text: "\n" },
  ];
  const sanitizedLog = sanitizeUiText(state.fixing.log || "").trim();
  const logLines = sanitizedLog ? sanitizedLog.split("\n").slice(-logRows) : [];
  for (const l of logLines) {
    const lo = l.toLowerCase();
    const isErr = ["error", "fail", "assert", "exception"].some((k) => lo.includes(k));
    driverChunks.push(l.startsWith("> ") ? fg(cCyan)(l) : isErr ? fg(cRed)(l) : dim(l));
    driverChunks.push({ __isChunk: true as const, text: "\n" });
  }
  for (let i = logLines.length; i < logRows; i++) {
    driverChunks.push({ __isChunk: true as const, text: "\n" });
  }
  view.runDriver.content = new StyledText(driverChunks);
  view.runDriver.visible = true;
}

function updateErrorPanel(view: ViewTree, state: AppState, isDone: boolean, rows: number): void {
  if (!isDone) {
    view.runErrors.visible = false;
    return;
  }
  const failed = state.jobs.filter(
    (j) => (j.status === "escalated" || j.status === "failed") && j.errorLog,
  );
  if (failed.length === 0) {
    view.runErrors.visible = false;
    return;
  }

  const maxErrorLines = Math.max(3, Math.floor(rows * 0.35));
  const entries: Array<{ kind: "header" | "line"; text: string }> = [];
  let droppedPerJob = 0;
  for (const j of failed) {
    entries.push({ kind: "header", text: `x ${sanitizeUiText(j.name)}` });
    const allLines = sanitizeUiText(j.errorLog).trim().split("\n");
    const tail = allLines.slice(-6);
    droppedPerJob += allLines.length - tail.length;
    for (const line of tail) {
      entries.push({ kind: "line", text: line });
    }
  }

  let visibleEntries = entries;
  let omitted = droppedPerJob;
  if (entries.length > maxErrorLines) {
    const budget = Math.max(1, maxErrorLines - 1);
    visibleEntries = entries.slice(0, budget);
    omitted += entries.length - visibleEntries.length;
  }

  const errChunks: ReturnType<typeof bold>[] = [];
  for (const entry of visibleEntries) {
    if (entry.kind === "header") {
      errChunks.push({ __isChunk: true as const, text: "\n" });
      errChunks.push(fg(cRed)(bold(entry.text)));
      errChunks.push({ __isChunk: true as const, text: "\n" });
    } else {
      errChunks.push(
        entry.text.toLowerCase().includes("error") ? fg(cRed)(entry.text) : dim(entry.text),
      );
      errChunks.push({ __isChunk: true as const, text: "\n" });
    }
  }
  if (omitted > 0) {
    errChunks.push(dim(`... (+${omitted} more)`));
    errChunks.push({ __isChunk: true as const, text: "\n" });
  }
  view.runErrors.content = new StyledText(errChunks);
  view.runErrors.visible = true;
}

function updateCommitPanel(view: ViewTree, state: AppState, isDone: boolean): void {
  if (!isDone || !state.lastReport) {
    view.runCommit.visible = false;
    return;
  }
  const report = state.lastReport;
  if (report.reason === "commit_failed") {
    const suffix = report.commitSha ? ` (${report.commitSha.slice(0, 8)})` : "";
    view.runCommit.content = new StyledText([
      fg(cRed)("x "),
      fg(cRed)(bold(`commit failed${suffix}`)),
    ]);
    view.runCommit.visible = true;
    return;
  }
  if (report.commitSha) {
    const commitChunks = [
      fg(cGreen)("*"),
      dim(" committed "),
      fg(cOrange)(bold(report.commitSha.slice(0, 8))),
      dim(` fix(pulse): ${sanitizeUiText(report.fixed.join(", "))}`),
    ];
    if (report.pushed) commitChunks.push(fg(cGreen)(" pushed"));
    else if (report.reason === "push_failed") commitChunks.push(fg(cRed)(" push failed"));
    view.runCommit.content = new StyledText(commitChunks);
    view.runCommit.visible = true;
    return;
  }
  const skipMsg = commitSkipMessage(report.reason);
  if (!skipMsg) {
    view.runCommit.visible = false;
    return;
  }
  view.runCommit.content = new StyledText([dim("* "), dim(skipMsg)]);
  view.runCommit.visible = true;
}

function updateFooter(
  view: ViewTree,
  state: AppState,
  w: number,
  isRunning: boolean,
  isDone: boolean,
  allPassed: boolean,
): void {
  const statusText = buildStatusText(isRunning, isDone, allPassed, state.lastReport);
  const statusChunk = allPassed
    ? fg(cGreen)(bold(statusText))
    : isDone
      ? fg(cRed)(bold(statusText))
      : fg(cBlue)(bold(statusText));
  const cmdsText = isDone ? "enter run again  q quit" : "q quit  ctrl+c abort";
  const cmdsChunk = isDone
    ? new StyledText([bold("enter"), dim(" run again  "), bold("q"), dim(" quit")])
    : new StyledText([bold("q"), dim(" quit  "), bold("ctrl+c"), dim(" abort")]);
  const footerChunks: ReturnType<typeof bold>[] = [
    ...styledLine(w).chunks,
    { __isChunk: true as const, text: "\n" },
    statusChunk,
  ];
  const combinedWidth = displayWidth(statusText) + displayWidth(cmdsText) + 2;
  if (combinedWidth <= w) {
    const gap = Math.max(2, w - displayWidth(statusText) - displayWidth(cmdsText));
    footerChunks.push({ __isChunk: true as const, text: " ".repeat(gap) }, ...cmdsChunk.chunks);
  } else {
    footerChunks.push({ __isChunk: true as const, text: "\n" }, ...cmdsChunk.chunks);
  }
  view.runFooter.content = new StyledText(footerChunks);
}
