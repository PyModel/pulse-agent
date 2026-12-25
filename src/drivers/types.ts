// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import type { FixContext, FixOutcome } from "../core/models.js";

/** How the prompt text is passed to a CLI agent process. */
export type AgentPromptMode = "arg" | "stdin";

/** Output stream parser used while an agent driver executes. */
export type AgentOutputParser = "plain" | "claude-stream-json";

/** Structured failure taxonomy for driver fix attempts. */
export type DriverFailureCode =
  | "ok"
  | "timeout"
  | "aborted"
  | "no_changes"
  | "protected_edit"
  | "control_state_changed"
  | "symlink_violation"
  | "outside_allowed_paths"
  | "nonzero_exit"
  | "stream_error"
  | "spawn_error"
  | "unavailable";

/** Extended outcome returned by drivers with timing, cost, and structured failure classification. */
export interface DriverResult extends FixOutcome {
  durationMs?: number;
  failureCode?: DriverFailureCode;
  costUsd?: number;
}

/** Per-invocation options accepted by agent drivers during repair attempts. */
export interface FixOptions {
  allowedPaths?: readonly string[];
  model?: string;
  timeoutSeconds?: number;
  retryDiff?: string;
}

/** Declarative specification for any CLI coding agent backend. */
export interface AgentDriverSpec {
  name: string;
  binary: string;
  fixArgs: string[];
  readOnlyArgs: string[];
  promptMode?: AgentPromptMode;
  readOnlyPromptMode?: AgentPromptMode;
  outputParser?: AgentOutputParser;
  timeoutSeconds?: number;
  env?: Record<string, string>;
  readOnlyEnv?: Record<string, string>;
  allowEnv?: readonly string[];
  modelFlag?: string;
}

/** Contract that every agent backend (built-in or custom CLI) must implement. */
export interface AgentDriver {
  name: string;
  onOutput: ((log: string) => void) | null;
  fix(context: FixContext, signal?: AbortSignal, options?: FixOptions): Promise<DriverResult>;
}
