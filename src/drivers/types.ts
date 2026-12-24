// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import type { FixContext, FixOutcome } from "../core/models.js";

/** How the prompt text is passed to a CLI agent process. */
export type AgentPromptMode = "arg" | "stdin";

/** Output stream parser used while an agent driver executes. */
export type AgentOutputParser = "plain" | "claude-stream-json";

/** Declarative specification for any CLI coding agent backend. */
export interface AgentDriverSpec {
  name: string;
  binary: string;
  fixArgs: string[];
  readOnlyArgs: string[];
  promptMode?: AgentPromptMode;
  outputParser?: AgentOutputParser;
  timeoutSeconds?: number;
  env?: Record<string, string>;
}

/** Contract that every agent backend (built-in or custom CLI) must implement. */
export interface AgentDriver {
  name: string;
  onOutput: ((log: string) => void) | null;
  fix(context: FixContext, signal?: AbortSignal): Promise<FixOutcome>;
}
