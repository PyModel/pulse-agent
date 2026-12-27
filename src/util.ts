// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { constants, accessSync, statSync } from "node:fs";
import { delimiter, join, resolve, sep } from "node:path";

const WINDOWS_DEFAULT_PATHEXT = [".COM", ".EXE", ".BAT", ".CMD"];

function isExecutableFile(candidate: string): boolean {
  try {
    const st = statSync(candidate);
    if (!st.isFile()) return false;
    if (process.platform === "win32") {
      accessSync(candidate, constants.F_OK);
      return true;
    }
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function windowsCandidates(basePath: string): string[] {
  const rawExt = process.env.PATHEXT;
  const exts = rawExt ? rawExt.split(";").filter((e) => e.length > 0) : WINDOWS_DEFAULT_PATHEXT;
  const lower = basePath.toLowerCase();
  const hasKnownExt = exts.some((ext) => lower.endsWith(ext.toLowerCase()));
  if (hasKnownExt) return [basePath];
  return [basePath, ...exts.map((ext) => `${basePath}${ext}`)];
}

function hasPathSeparator(binary: string): boolean {
  return (
    binary.includes("/") ||
    binary.includes(sep) ||
    (process.platform === "win32" && binary.includes("\\"))
  );
}

export function which(binary: string, cwd?: string): boolean {
  if (!binary || binary.startsWith("-") || binary.includes("\0")) return false;
  const baseCwd = cwd ?? process.cwd();
  if (hasPathSeparator(binary)) {
    const resolved = resolve(baseCwd, binary);
    const candidates = process.platform === "win32" ? windowsCandidates(resolved) : [resolved];
    return candidates.some(isExecutableFile);
  }
  const pathEnv = process.env.PATH ?? "";
  if (!pathEnv) return false;
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const base = join(dir, binary);
    const candidates = process.platform === "win32" ? windowsCandidates(base) : [base];
    if (candidates.some(isExecutableFile)) return true;
  }
  return false;
}

function skipStringTerminated(text: string, start: number, allowBel: boolean): number {
  let i = start;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (allowBel && c === 0x07) return i + 1;
    if (c === 0x1b && text.charCodeAt(i + 1) === 0x5c) return i + 2;
    i++;
  }
  return text.length;
}

function skipCsi(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c < 0x30 || c > 0x3f) break;
    i++;
  }
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c > 0x2f) break;
    i++;
  }
  if (i < text.length) {
    const finalByte = text.charCodeAt(i);
    if (finalByte >= 0x40 && finalByte <= 0x7e) return i + 1;
  }
  return i;
}

function skipEscapeSequence(text: string, escIndex: number): number {
  if (escIndex + 1 >= text.length) return escIndex + 1;
  const next = text.charCodeAt(escIndex + 1);
  if (next === 0x5d) return skipStringTerminated(text, escIndex + 2, true);
  if (next === 0x5b) return skipCsi(text, escIndex + 2);
  if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
    return skipStringTerminated(text, escIndex + 2, false);
  }
  if (next >= 0x20 && next <= 0x2f) {
    let i = escIndex + 2;
    while (i < text.length && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x2f) i++;
    return i < text.length && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x7e ? i + 1 : i;
  }
  if (next >= 0x30 && next <= 0x7e) return escIndex + 2;
  return escIndex + 1;
}

function isSafeTerminalChar(code: number): boolean {
  return (code >= 0x20 && code !== 0x7f) || code === 0x0a || code === 0x09;
}

/** Strip terminal escape sequences (OSC, CSI, ESC) and C0 control characters except newline/tab. */
export function stripTerminalControl(text: string): string {
  const out: string[] = [];
  let safeStart = 0;
  let i = 0;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (isSafeTerminalChar(c)) {
      i++;
      continue;
    }
    if (i > safeStart) out.push(text.slice(safeStart, i));
    if (c === 0x1b) {
      i = skipEscapeSequence(text, i);
    } else if (c === 0x0d) {
      out.push("\n");
      i += text.charCodeAt(i + 1) === 0x0a ? 2 : 1;
    } else {
      i++;
    }
    safeStart = i;
  }
  if (safeStart < text.length) out.push(text.slice(safeStart));
  return out.join("");
}

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const URL_USERINFO_RE = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/@"'<>]+@/gi;
const AUTH_HEADER_RE = /(\b(?:basic|bearer)\s+)\S+/gi;
const NAMED_SECRET_ASSIGN_RE =
  /(\b(?:DATABASE|REDIS|POSTGRES(?:QL)?|MYSQL|MONGODB|AMQP)_URL["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;
const CREDENTIAL_ASSIGN_RE =
  /((?<![\w-])[\w-]{0,128}(?:token|password|passwd|secret|api[_-]?key|private[_-]?key|access[_-]?key|credential|auth(?:[_-]?config)?|[_-]key)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;
const KNOWN_TOKEN_RE =
  /\b(?:(?:AKIA|ASIA)[0-9A-Z]{16}|glpat-[A-Za-z0-9_-]{20,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{20,}|(?:gh[pousr]_|github_pat_|sk-)[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g;
const SENSITIVE_ENV_KEY_RE =
  /(?:token|password|passwd|secret|api_?key|private_?key|access_?key|credential|auth(?:_?config)?|_key)$|^(?:database|redis|postgres(?:ql)?|mysql|mongodb|amqp)_url$/i;

function collectSensitiveEnvValues(): string[] {
  const values: string[] = [];
  for (const [key, value] of Object.entries(process.env)) {
    if (value && value.length >= 8 && SENSITIVE_ENV_KEY_RE.test(key)) {
      values.push(value);
    }
  }
  return values;
}

function redactWithEnvValues(text: string, envValues: readonly string[]): string {
  if (!text) return text;
  let result = text
    .replace(PEM_PRIVATE_KEY_RE, "[redacted]")
    .replace(URL_USERINFO_RE, "$1[redacted]@")
    .replace(AUTH_HEADER_RE, "$1[redacted]")
    .replace(NAMED_SECRET_ASSIGN_RE, "$1[redacted]")
    .replace(CREDENTIAL_ASSIGN_RE, "$1[redacted]")
    .replace(KNOWN_TOKEN_RE, "[redacted]");
  for (const value of envValues) {
    if (result.includes(value)) result = result.replaceAll(value, "[redacted]");
  }
  return result;
}

/** Snapshot sensitive env values once for high-volume batch redaction (e.g., multi-job prompts). */
export function createRedactor(): (text: string) => string {
  const envValues = collectSensitiveEnvValues();
  return (text: string) => redactWithEnvValues(text, envValues);
}

/** Reduce exposure at UI and prompt boundaries. Arbitrary job text still requires trusted input. */
export function redact(text: string): string {
  return redactWithEnvValues(text, collectSensitiveEnvValues());
}

/** Ignore blank lines and shell comments when admitting a trusted verification plan. */
export function hasShellCommand(text: string) {
  return !text.includes("\0") && /^\s*[^#\s]/m.test(text);
}
