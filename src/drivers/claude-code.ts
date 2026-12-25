// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import type { FixContext } from "../core/models.js";
import { redact } from "../util.js";
import { GenericCliDriver } from "./generic.js";
import { BUILTIN_PRESETS } from "./registry.js";
import type { AgentDriver, DriverResult, FixOptions } from "./types.js";

export const MAX_ACTIVITY_LINES = 200;

export interface StreamHandler {
  onStdout(chunk: string): void;
  finish(): string;
  hasError(): boolean;
  getError(): string | null;
  getCostUsd(): number | undefined;
}

export interface ParsedEvent {
  kind: "text" | "tool_use" | "tool_result" | "result";
  content: string;
}

function parseJsonRecord(trimmed: string): {
  record: Record<string, unknown> | null;
  error: string | null;
} {
  let data: unknown;
  try {
    data = JSON.parse(trimmed);
  } catch (err) {
    return {
      record: null,
      error: `Invalid Claude JSON frame: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { record: null, error: "Invalid Claude event" };
  }
  return { record: data as Record<string, unknown>, error: null };
}

function extractResultCost(record: Record<string, unknown>): number | undefined {
  const raw =
    typeof record.total_cost_usd === "number"
      ? record.total_cost_usd
      : typeof record.cost_usd === "number"
        ? record.cost_usd
        : undefined;
  return raw !== undefined && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
}

function isValidSuccessResult(record: Record<string, unknown>, alreadyCompleted: boolean): boolean {
  return (
    !alreadyCompleted &&
    record.subtype === "success" &&
    (!("is_error" in record) || record.is_error === false)
  );
}

export function createClaudeStreamHandler(emit: ((log: string) => void) | null): StreamHandler {
  const activity: string[] = [];
  let pending = "";
  let resultText = "";
  let completed = false;
  let streamError: string | null = null;
  let costUsd: number | undefined;

  const recordError = (message: string) => {
    if (streamError === null) streamError = message;
  };

  // R71: Never throw synchronously inside onStdout; record diagnostics for finish()/hasError()
  // so runProcess lets Claude exit cleanly and preserves real exitCode, stderr, and driverLog.
  const consume = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const { record, error } = parseJsonRecord(trimmed);
    if (error || !record) {
      recordError(error ?? "Invalid Claude event");
      return;
    }
    if (record.type === "result") {
      if (!isValidSuccessResult(record, completed)) {
        recordError("Claude did not return a successful result");
        return;
      }
      completed = true;
      costUsd = extractResultCost(record) ?? costUsd;
    }
    // R72: Reuse already-parsed object; activity entries are redacted once on insert.
    resultText = handleStdoutLine(record, activity, resultText, (lines) => {
      emit?.(lines.join("\n"));
    });
  };

  return {
    onStdout(chunk: string) {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) consume(line);
    },
    finish() {
      if (pending) {
        consume(pending);
        pending = "";
      }
      if (streamError !== null) throw new Error(streamError);
      if (!completed) {
        recordError("Missing Claude result");
        throw new Error("Missing Claude result");
      }
      return resultText.slice(0, 200);
    },
    hasError() {
      return streamError !== null;
    },
    getError() {
      return streamError;
    },
    getCostUsd() {
      return costUsd;
    },
  };
}

export class ClaudeCodeDriver implements AgentDriver {
  readonly name = "claude";
  readonly timeoutSeconds: number;
  readonly binary: string;
  private readonly inner: GenericCliDriver;

  constructor(binary = "claude", timeoutSeconds = 600) {
    this.binary = binary;
    this.timeoutSeconds = timeoutSeconds;
    const base = BUILTIN_PRESETS.claude;
    if (!base) throw new Error("Missing built-in claude preset");
    this.inner = new GenericCliDriver({
      ...base,
      binary,
      timeoutSeconds,
    });
  }

  get onOutput(): ((log: string) => void) | null {
    return this.inner.onOutput;
  }

  set onOutput(cb: ((log: string) => void) | null) {
    this.inner.onOutput = cb;
  }

  async fix(
    context: FixContext,
    signal?: AbortSignal,
    options?: FixOptions,
  ): Promise<DriverResult> {
    return this.inner.fix(context, signal, options);
  }
}

function formatActivityLine(event: ParsedEvent): string | null {
  if (event.kind === "text") return event.content;
  if (event.kind === "tool_use") return `> ${event.content}`;
  if (event.kind === "tool_result") {
    const preview =
      event.content.length > 200 ? `${event.content.slice(0, 200)}...` : event.content;
    return `  ${preview}`;
  }
  return null;
}

export function handleStdoutLine(
  input: string | Record<string, unknown>,
  activity: string[],
  resultText: string,
  emit: (activity: string[]) => void,
): string {
  if (typeof input === "string" && !input.trim()) return resultText;
  const events = parseEvent(typeof input === "string" ? input.trim() : input);
  if (events.length === 0) return resultText;

  let nextResult = resultText;
  let updated = false;
  for (const event of events) {
    if (event.kind === "result") {
      nextResult = event.content;
      continue;
    }
    const formatted = formatActivityLine(event);
    if (formatted !== null) {
      activity.push(redact(formatted));
      if (activity.length > MAX_ACTIVITY_LINES) {
        activity.splice(0, activity.length - MAX_ACTIVITY_LINES);
      }
      updated = true;
    }
  }
  if (updated) emit(activity);
  return nextResult;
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

function parseAssistantEvent(data: Record<string, unknown>): ParsedEvent[] {
  const msg = data.message as Record<string, unknown> | undefined;
  const contentBlocks = Array.isArray(msg?.content) ? msg.content : [];
  const events: ParsedEvent[] = [];
  const textParts: string[] = [];

  const flushText = () => {
    if (textParts.length > 0) {
      events.push({ kind: "text", content: textParts.join(" ") });
      textParts.length = 0;
    }
  };

  for (const block of contentBlocks) {
    if (typeof block !== "object" || block === null) continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string" && b.text) {
      textParts.push(b.text);
    } else if (b.type === "tool_use") {
      flushText();
      events.push(parseToolUseBlock(b));
    }
  }
  flushText();
  return events;
}

function parseUserEvent(data: Record<string, unknown>): ParsedEvent[] {
  const msg = data.message as Record<string, unknown> | undefined;
  const contentBlocks = Array.isArray(msg?.content) ? msg.content : [];
  const events: ParsedEvent[] = [];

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
        events.push({ kind: "tool_result", content: resultContent.trim() });
      }
    }
  }
  return events;
}

export function parseEvent(input: string | Record<string, unknown>): ParsedEvent[] {
  let data: Record<string, unknown>;
  if (typeof input === "string") {
    const { record } = parseJsonRecord(input);
    if (!record) return [];
    data = record;
  } else {
    if (!input || typeof input !== "object" || Array.isArray(input)) return [];
    data = input;
  }

  const eventType = data.type;
  if (eventType === "assistant") return parseAssistantEvent(data);
  if (eventType === "user") return parseUserEvent(data);
  if (eventType === "result" && typeof data.result === "string") {
    return [{ kind: "result", content: data.result }];
  }
  return [];
}
