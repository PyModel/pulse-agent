// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
// PULSE TUI - OpenTUI-backed renderer (flicker-free)

import type { CIJob, CommitPushReason, RunReport } from "../models.js";
import type { RunnerCallback } from "../runner.js";
import { Spinner, TuiState } from "./state.js";
import { type ViewTree, buildViewTree, updateRunView, updateWelcome } from "./view.js";

export class PulseUI {
  private tuiState: TuiState;
  private spinner: Spinner;
  private view: ViewTree | null = null;
  private keypressHandler: ((event: { name?: string; ctrl?: boolean }) => void) | null = null;
  private activeTimer: ReturnType<typeof setInterval> | null = null;
  private agent: string;
  private repo: string;
  startedAt = 0;

  constructor(
    agent: string,
    repo: string,
    private readonly requestQuit: () => void,
  ) {
    this.tuiState = new TuiState();
    this.spinner = new Spinner();
    this.agent = agent;
    const trimmedRepo = repo.replace(/\/+$/, "");
    this.repo = trimmedRepo ? trimmedRepo.split("/").slice(-2).join("/") : "/";
  }

  setLoading(msg: string, step?: number) {
    this.tuiState.loadingMsg = msg;
    if (step !== undefined) this.tuiState.pipelineStep = step;
    this.startActiveTimer();
    this.refresh();
  }

  setNotice(msg: string) {
    this.tuiState.notice = msg;
    this.refresh();
  }

  initJobs(jobs: CIJob[]) {
    this.tuiState.initJobs(jobs);
    if (this.view) {
      this.view.welcomeBox.visible = false;
      this.view.runBox.visible = true;
    }
    this.startActiveTimer();
    this.refresh();
  }

  async start() {
    this.startedAt = performance.now();
    this.view = await buildViewTree(this.agent, this.repo);
    this.view.renderer.start();
    this.startActiveTimer();
    this.refresh();

    const quit = () => {
      this.tuiState.onQuit?.();
      this.requestQuit();
    };

    this.keypressHandler = (event) => {
      const name = event.name;
      if (name === "c" && event.ctrl) {
        if (this.tuiState.state.phase !== "done" && this.tuiState.onAbort) {
          this.tuiState.onAbort();
          return;
        }
        quit();
        return;
      }
      if (name === "q") {
        quit();
        return;
      }
      if (
        (name === "return" || name === "enter" || name === "r") &&
        this.tuiState.state.phase === "done"
      ) {
        this.tuiState.onRerun?.();
      }
    };
    this.view.renderer.keyInput.on("keypress", this.keypressHandler);
  }

  stop() {
    this.stopActiveTimer();
    if (this.keypressHandler && this.view) {
      this.view.renderer.keyInput.off("keypress", this.keypressHandler);
      this.keypressHandler = null;
    }
    if (this.view) {
      if (!this.view.renderer.isDestroyed) {
        this.view.renderer.destroy();
      }
      this.view = null;
    }
  }

  markDone(
    report: RunReport,
    commitSha: string | null,
    pushed: boolean,
    reason?: CommitPushReason,
  ) {
    this.tuiState.markDone(report, commitSha, pushed, reason);
    this.stopActiveTimer();
    this.refresh();
  }

  setOnAbort(fn: (() => void) | null): void {
    this.tuiState.onAbort = fn;
  }

  waitForRerun(signal?: AbortSignal): Promise<"rerun" | "quit" | "aborted"> {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve("aborted");
        return;
      }
      if (!process.stdin.isTTY && (process.stdin.readableEnded || process.stdin.destroyed)) {
        resolve("quit");
        return;
      }
      let settled = false;
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
        process.stdin.off("end", onStdinClose);
        process.stdin.off("close", onStdinClose);
        this.tuiState.onRerun = null;
        this.tuiState.onQuit = null;
      };
      const finish = (action: "rerun" | "quit" | "aborted") => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(action);
      };
      const onAbort = () => finish("aborted");
      const onStdinClose = () => finish("quit");
      signal?.addEventListener("abort", onAbort, { once: true });
      if (!process.stdin.isTTY) {
        process.stdin.once("end", onStdinClose);
        process.stdin.once("close", onStdinClose);
      }
      this.tuiState.onRerun = () => finish("rerun");
      this.tuiState.onQuit = () => finish("quit");
    });
  }

  get callback(): RunnerCallback {
    return {
      jobStarted: (n, a, m) => {
        this.tuiState.jobStarted(n, a, m);
        this.refresh();
      },
      jobLogUpdate: () => {},
      jobAttemptFinished: (n, r) => {
        this.tuiState.jobFinished(n, r);
        this.refresh();
      },
      jobFinished: (n, r) => {
        this.tuiState.jobFinished(n, r);
        this.refresh();
      },
      driverStarted: (n, d, jobNames) => {
        this.tuiState.driverStarted(n, d, jobNames);
        this.refresh();
      },
      driverLogUpdate: (n, l) => {
        this.tuiState.driverLogUpdate(n, l);
      },
    };
  }

  private startActiveTimer(): void {
    if (!this.view || this.view.renderer.isDestroyed || this.activeTimer) return;
    this.activeTimer = setInterval(() => {
      if (!this.view || this.view.renderer.isDestroyed) {
        this.stopActiveTimer();
        return;
      }
      this.spinner.tick();
      this.refresh();
    }, 100);
  }

  private stopActiveTimer(): void {
    this.spinner.stop();
    if (this.activeTimer) {
      clearInterval(this.activeTimer);
      this.activeTimer = null;
    }
  }

  private refresh(): void {
    if (!this.view || this.view.renderer.isDestroyed) return;
    try {
      const state = this.tuiState.state;
      if (state.phase === "welcome") {
        updateWelcome(this.view, this.tuiState, this.spinner);
      } else {
        updateRunView(this.view, this.tuiState, this.agent, this.repo, this.spinner);
      }
      if (!this.view.renderer.isDestroyed) {
        this.view.renderer.requestRender();
      }
    } catch {
      // Ignore late post-destroy render attempts during concurrent shutdown.
    }
  }
}
