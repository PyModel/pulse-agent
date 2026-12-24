// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import type { FixContext, FixOutcome } from "../core/models.js";
import { invokeFixer } from "./process.js";

import { buildPrompt } from "./prompt.js";
import type { AgentDriver } from "./types.js";

export class CodexDriver implements AgentDriver {
  name = "codex";
  timeoutSeconds: number;
  binary: string;
  onOutput: ((log: string) => void) | null = null;

  constructor(binary = "codex", timeoutSeconds = 600) {
    this.binary = binary;
    this.timeoutSeconds = timeoutSeconds;
  }

  async fix(context: FixContext, signal?: AbortSignal): Promise<FixOutcome> {
    return invokeFixer(context, {
      binary: this.binary,
      timeoutSeconds: this.timeoutSeconds,
      signal,
      args: [
        "exec",
        "--ephemeral",
        "--ignore-user-config",
        "--sandbox",
        "workspace-write",
        "--web-search",
        "disabled",
        "-c",
        "sandbox_workspace_write.network_access=false",
        "-c",
        'approval_policy="never"',
        "--",
        buildPrompt(context),
      ],
    });
  }
}
