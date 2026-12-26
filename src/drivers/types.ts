// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import type { FixContext, FixOutcome } from "../core/models.js";

/** How the prompt text is passed to a CLI agent process. */
export type AgentPromptMode = "arg" | "stdin";

/** Transport protocol used to communicate with the coding agent. */
export type AgentProtocol = "cli" | "acp";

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
  alreadyIsolated?: boolean;
}

/** Declarative specification for any CLI or ACP coding agent backend. */
export interface AgentDriverSpec {
  name: string;
  binary: string;
  protocol?: AgentProtocol;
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

/** Contract that every agent backend (built-in, custom CLI, or ACP) must implement. */
export interface AgentDriver {
  name: string;
  onOutput: ((log: string) => void) | null;
  fix(context: FixContext, signal?: AbortSignal, options?: FixOptions): Promise<DriverResult>;
}
