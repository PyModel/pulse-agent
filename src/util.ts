// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { execFileSync } from "node:child_process";

export function which(binary: string): boolean {
  if (!binary || binary.startsWith("-")) return false;
  try {
    execFileSync("which", [binary], { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/** Reduce exposure at UI and prompt boundaries. Arbitrary job text still requires trusted input. */
export function redact(text: string): string {
  let result = text
    .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/(\b(?:basic|bearer)\s+)\S+/gi, "$1[redacted]")
    .replace(
      /(\b[\w-]{0,128}(?:token|password|secret|api[_-]?key)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1[redacted]",
    )
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-)[a-zA-Z0-9_-]{16,}/g, "[redacted]");
  for (const [key, value] of Object.entries(process.env)) {
    if (value && value.length >= 8 && /(?:token|password|secret|api_?key|private_?key)$/i.test(key))
      result = result.replaceAll(value, "[redacted]");
  }
  return result;
}
