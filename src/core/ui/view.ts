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
  formatElapsed,
  pad,
  styledLine,
  styledProgressBar,
} from "./format.js";
import { createRenderer } from "./renderer.js";
import type { AppState, Spinner, TuiState } from "./state.js";

export interface ViewTree {
  renderer: CliRenderer;
  root: BoxRenderable;
  welcomeBox: BoxRenderable;
  welcomeLogo: ASCIIFontRenderable;
  welcomeTagline: TextRenderable;
  welcomeStats: TextRenderable;
  welcomePipeline: TextRenderable;
  welcomeLoading: TextRenderable;
  welcomeNotice: TextRenderable;
  runBox: BoxRenderable;
  runLogo: ASCIIFontRenderable;
  runInfo: TextRenderable;
  runProgress: TextRenderable;
  runJobs: TextRenderable;
  runDriver: TextRenderable;
  runErrors: TextRenderable;
  runCommit: TextRenderable;
  runPipeline: TextRenderable;
  runFooter: TextRenderable;
}

export async function buildViewTree(agent: string, repo: string): Promise<ViewTree> {
  const { root, renderer } = await createRenderer();

  const welcomeBox = new BoxRenderable(renderer, {
    id: "welcome",
    flexDirection: "column",
    flexGrow: 1,
    alignItems: "center",
    justifyContent: "center",
    visible: true,
  });
  root.add(welcomeBox);

  const welcomeLogo = new ASCIIFontRenderable(renderer, {
    id: "welcome-logo",
    text: "PULSE",
    font: "block",
    color: [cCyan, cBlue],
  });
  welcomeBox.add(welcomeLogo);

  const welcomeTagline = new TextRenderable(renderer, {
    id: "welcome-tagline",
    content: t`${bold("Run your CI jobs locally. Fix failures with AI.")}`,
    alignSelf: "center",
  });
  welcomeBox.add(welcomeTagline);

  const welcomeStats = new TextRenderable(renderer, {
    id: "welcome-stats",
    content: t`${fg(cBlue)(bold("Agent"))} ${dim(agent)}   ${fg(cCyan)("\u00b7")}   ${fg(cCyan)(bold("Repo"))} ${dim(repo)}   ${fg(cCyan)("\u00b7")}   ${fg(cPurple)(bold(`v${VERSION}`))}`,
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

  const runLogo = new ASCIIFontRenderable(renderer, {
    id: "run-logo",
    text: "PULSE",
    font: "tiny",
    color: cCyan,
  });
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
  view.welcomePipeline.content = buildPipelineText(tuiState.pipelineStep);
  view.welcomeLoading.content = t`${fg(cCyan)(spinner.frame)}  ${dim(tuiState.loadingMsg)}`;
  view.welcomeNotice.content = tuiState.notice
    ? t`${fg(cOrange)("⚠")}  ${fg(cOrange)(tuiState.notice)}`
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
  const cols = view.renderer.width;
  const w = Math.max(40, cols - 8);
  const barW = Math.max(20, Math.min(w - 25, 60));

  const runnable = state.jobs.filter((j) => j.status !== "skipped");
  const skipped = state.jobs.filter((j) => j.status === "skipped");
  const done = runnable.filter((j) =>
    ["passed", "escalated", "failed", "not_run"].includes(j.status),
  ).length;
  const running = runnable.filter((j) => ["running", "fixing"].includes(j.status)).length;
  const isRunning = state.phase === "running";
  const isDone = state.phase === "done";
  const allPassed = isDone && state.lastReport?.overallStatus === "passed";

  const ms = Date.now() - state.startTime;
  const pct = isDone
    ? 100
    : Math.round(
        Math.min(
          ((done + running * 0.5) / (runnable.length || 1)) * 100 + Math.min(ms / 1000, 10),
          99,
        ),
      );
  const barColor = allPassed ? cGreen : isDone ? cRed : cBlue;

  const infoChunks = [
    dim("Agent: "),
    fg(cBlue)(bold(agent)),
    dim("  "),
    dim("Repo: "),
    fg(cCyan)(bold(repo)),
  ];
  if (state.runCount > 0) infoChunks.push(dim("  Run: "), fg(cPurple)(`#${state.runCount}`));
  infoChunks.push(dim("  Jobs: "), fg(cCyan)(String(runnable.length)));
  if (skipped.length > 0) infoChunks.push(dim("  Skipped: "), dim(String(skipped.length)));
  view.runInfo.content = new StyledText(infoChunks);

  const progressChunks = [
    styledProgressBar(pct, barW, barColor),
    new StyledText([dim(` ${done}/${runnable.length} `), dim(`${pct}%`)]),
  ];
  if (isRunning) {
    progressChunks.push(
      new StyledText([fg(cCyan)(` ${spinner.frame} `), fg(cCyan)(formatElapsed(ms))]),
    );
  }
  if (isDone && state.lastReport) {
    progressChunks.push(new StyledText([dim(` ${state.lastReport.elapsed.toFixed(1)}s`)]));
  }
  view.runProgress.content = new StyledText(
    progressChunks.flatMap((st) => (st instanceof StyledText ? st.chunks : [])),
  );

  const jobLines: StyledText[] = [
    styledLine(w),
    new StyledText([
      fg(cBlue)(bold(pad("STATUS", 8))),
      fg(cBlue)(bold(pad("JOB", 24))),
      fg(cBlue)(bold(pad("STAGE", 18))),
      { __isChunk: true as const, text: "  " },
      fg(cBlue)(bold("INFO")),
    ]),
    styledLine(w),
    ...runnable.map((j) => buildJobRow(j, spinner.frame)),
  ];
  if (skipped.length > 0) {
    jobLines.push(styledLine(w), ...skipped.map((j) => buildJobRow(j, spinner.frame)));
  }
  jobLines.push(styledLine(w));
  view.runJobs.content = new StyledText(
    jobLines.flatMap((st, i) => {
      const chunks = [...st.chunks];
      if (i < jobLines.length - 1) chunks.push({ __isChunk: true as const, text: "\n" });
      return chunks;
    }),
  );

  updateDriverPanel(view, state, spinner);
  updateErrorPanel(view, state, isDone);
  updateCommitPanel(view, state, isDone);
  view.runPipeline.content = buildPipelineText(tuiState.pipelineStep);
  updateFooter(view, state, w, isRunning, isDone, allPassed);
}

function updateDriverPanel(view: ViewTree, state: AppState, spinner: Spinner): void {
  if (!state.fixing) {
    view.runDriver.visible = false;
    return;
  }
  const LOG_ROWS = 12;
  const driverChunks: ReturnType<typeof bold>[] = [
    fg(cPurple)(spinner.frame),
    fg(cPurple)(bold(` ${state.fixing.label}`)),
    dim("  fixing with "),
    fg(cBlue)(bold(state.fixing.driver)),
    { __isChunk: true as const, text: "\n" },
  ];
  const logLines = (state.fixing.log || "")
    .trim()
    .split("\n")
    .filter(
      (l) => !l.includes("\u2192") && !l.includes("PULSE -") && !l.includes("\u2500\u2500\u2500"),
    )
    .slice(-LOG_ROWS);
  for (const l of logLines) {
    const lo = l.toLowerCase();
    const isErr = ["error", "fail", "assert", "exception"].some((k) => lo.includes(k));
    driverChunks.push(l.startsWith("> ") ? fg(cCyan)(l) : isErr ? fg(cRed)(l) : dim(l));
    driverChunks.push({ __isChunk: true as const, text: "\n" });
  }
  for (let i = logLines.length; i < LOG_ROWS; i++) {
    driverChunks.push({ __isChunk: true as const, text: "\n" });
  }
  view.runDriver.content = new StyledText(driverChunks);
  view.runDriver.visible = true;
}

function updateErrorPanel(view: ViewTree, state: AppState, isDone: boolean): void {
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
  const errChunks: ReturnType<typeof bold>[] = [];
  for (const j of failed) {
    errChunks.push({ __isChunk: true as const, text: "\n" });
    errChunks.push(fg(cRed)(bold(`x ${j.name}`)));
    errChunks.push({ __isChunk: true as const, text: "\n" });
    for (const l of j.errorLog.trim().split("\n").slice(-6)) {
      errChunks.push(l.toLowerCase().includes("error") ? fg(cRed)(l) : dim(l));
      errChunks.push({ __isChunk: true as const, text: "\n" });
    }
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
  if (report.commitSha) {
    const commitChunks = [
      fg(cGreen)("*"),
      dim(" committed "),
      fg(cOrange)(bold(report.commitSha.slice(0, 8))),
      dim(` fix(pulse): ${report.fixed.join(", ")}`),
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
  const gap = Math.max(2, w - statusText.length - cmdsText.length);
  view.runFooter.content = new StyledText([
    ...styledLine(w).chunks,
    { __isChunk: true as const, text: "\n" },
    statusChunk,
    { __isChunk: true as const, text: " ".repeat(gap) },
    ...cmdsChunk.chunks,
  ]);
}
