// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import type { FixContext, FixOutcome } from "../core/models.js";
import { redact } from "../util.js";
import { invokeFixer } from "./process.js";
import { buildPrompt } from "./prompt.js";
import type { AgentDriver } from "./types.js";

export interface StreamHandler {
  onStdout(chunk: string): void;
  finish(): string;
}

export function createClaudeStreamHandler(emit: ((log: string) => void) | null): StreamHandler {
  const activity: string[] = [];
  let pending = "";
  let resultText = "";
  let completed = false;

  const consume = (line: string) => {
    if (!line.trim()) return;
    const data: unknown = JSON.parse(line);
    if (!data || typeof data !== "object") throw new Error("Invalid Claude event");
    if ("type" in data && data.type === "result") {
      if (
        completed ||
        !("subtype" in data) ||
        data.subtype !== "success" ||
        ("is_error" in data && data.is_error !== false)
      ) {
        throw new Error("Claude did not return a successful result");
      }
      completed = true;
    }
    resultText = handleStdoutLine(line, activity, resultText, (a) => emit?.(redact(a.join("\n"))));
  };

  return {
    onStdout(chunk: string) {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) consume(line);
    },
    finish() {
      consume(pending);
      if (!completed) throw new Error("Missing Claude result");
      return resultText.slice(0, 200);
    },
  };
}

export class ClaudeCodeDriver implements AgentDriver {
  name = "claude";
  timeoutSeconds: number;
  binary: string;
  onOutput: ((log: string) => void) | null = null;

  constructor(binary = "claude", timeoutSeconds = 600) {
    this.binary = binary;
    this.timeoutSeconds = timeoutSeconds;
  }

  async fix(context: FixContext, signal?: AbortSignal): Promise<FixOutcome> {
    const stream = createClaudeStreamHandler((log) => this.onOutput?.(log));
    return invokeFixer(context, {
      binary: this.binary,
      timeoutSeconds: this.timeoutSeconds,
      signal,
      args: [
        "-p",
        buildPrompt(context),
        "--restricted",
        "--strict-mcp-config",
        "--tools",
        "Read,Edit,Write,Glob,Grep",
        "--permission-mode",
        "acceptEdits",
        "--output-format",
        "stream-json",
        "--verbose",
      ],
      onStdout: stream.onStdout,
      finish: stream.finish,
    });
  }
}

interface ParsedEvent {
  kind: "text" | "tool_use" | "tool_result" | "result";
  content: string;
}

export function handleStdoutLine(
  line: string,
  activity: string[],
  resultText: string,
  emit: (activity: string[]) => void,
): string {
  if (!line.trim()) return resultText;
  const event = parseEvent(line.trim());
  if (!event) return resultText;
  if (event.kind === "text") {
    activity.push(event.content);
    emit(activity);
  } else if (event.kind === "tool_use") {
    activity.push(`> ${event.content}`);
    emit(activity);
  } else if (event.kind === "tool_result") {
    const preview =
      event.content.length > 200 ? `${event.content.slice(0, 200)}...` : event.content;
    activity.push(`  ${preview}`);
    emit(activity);
  } else if (event.kind === "result") {
    return event.content;
  }
  return resultText;
}

function parseToolUseBlock(b: Record<string, unknown>): ParsedEvent {
  const toolName = (b.name as string) ?? "tool";
  const input = (b.input as Record<string, unknown>) ?? {};
  const label =
    (input.description as string) ||
    (input.command as string) ||
    (input.file_path as string) ||
    (input.path as string) ||
    (input.pattern as string) ||
    (input.query as string) ||
    "";
  return { kind: "tool_use", content: label ? `${toolName}: ${label}` : toolName };
}

function parseAssistantEvent(data: Record<string, unknown>): ParsedEvent | null {
  const msg = data.message as Record<string, unknown> | undefined;
  const contentBlocks = Array.isArray(msg?.content) ? msg.content : [];
  const parts: string[] = [];

  for (const block of contentBlocks) {
    if (typeof block !== "object" || block === null) continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string" && b.text) {
      parts.push(b.text);
    } else if (b.type === "tool_use") {
      return parseToolUseBlock(b);
    }
  }
  if (parts.length > 0) return { kind: "text", content: parts.join(" ") };
  return null;
}

function parseUserEvent(data: Record<string, unknown>): ParsedEvent | null {
  const msg = data.message as Record<string, unknown> | undefined;
  const contentBlocks = Array.isArray(msg?.content) ? msg.content : [];
  for (const block of contentBlocks) {
    if (typeof block !== "object" || block === null) continue;
    const b = block as Record<string, unknown>;
    if (b.type === "tool_result") {
      let resultContent = b.content;
      if (Array.isArray(resultContent)) {
        resultContent = resultContent
          .filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null)
          .map((x) => (x.text as string) ?? "")
          .join(" ");
      }
      if (typeof resultContent === "string" && resultContent.trim()) {
        return { kind: "tool_result", content: resultContent.trim() };
      }
    }
  }
  return null;
}

export function parseEvent(line: string): ParsedEvent | null {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(line);
  } catch {
    return null;
  }

  if (!data || typeof data !== "object") return null;
  const eventType = data.type;

  if (eventType === "assistant") return parseAssistantEvent(data);
  if (eventType === "user") return parseUserEvent(data);
  if (eventType === "result" && typeof data.result === "string")
    return { kind: "result", content: data.result };

  return null;
}
