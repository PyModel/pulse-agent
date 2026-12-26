// SPDX-License-Identifier: MIT
// Typed worker entrypoint for read-only PR Shepherd status queries.
// Runs in an isolated child process so POSIX process-group SIGKILL interrupts hung network waits.
// Self-contained (node:* imports only) so Node 24 can execute src/pr/shepherd-worker.ts directly.
import { chmodSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REDACTED_KEYS = new Set([
  "body",
  "logExcerpt",
  "instructions",
  "summaryText",
  "humanMessage",
]);

const MAX_DIAGNOSTIC_CHARS = 500;
const PEM_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@"'<>]+@/gi;
const AUTH_HEADER_RE = /(\b(?:basic|bearer)\s+)\S+/gi;
const NAMED_SECRET_RE =
  /(\b(?:DATABASE|REDIS|POSTGRES(?:QL)?|MYSQL|MONGODB|AMQP)_URL["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;
const CREDENTIAL_ASSIGN_RE =
  /(\b[\w-]{0,128}(?:token|password|passwd|secret|api[_-]?key|private[_-]?key|access[_-]?key|credential|auth(?:[_-]?config)?|[_-]key)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;
const KNOWN_TOKEN_RE =
  /\b(?:(?:AKIA|ASIA)[0-9A-Z]{16}|glpat-[A-Za-z0-9_-]{20,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{20,}|(?:gh[pousr]_|github_pat_|sk-)[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g;
const SENSITIVE_ENV_KEY_RE =
  /(?:token|password|passwd|secret|api_?key|private_?key|access_?key|credential|auth(?:_?config)?|_key)$|^(?:database|redis|postgres(?:ql)?|mysql|mongodb|amqp)_url$/i;

export interface ShepherdApiModule {
  createPrShepherd(options: { transport: "graphql"; cwd?: string }): {
    status(
      input: { pr: string; reportResolvedThreadsSeparately: boolean },
      worker?: { ghAuthHome: string },
    ): Promise<unknown>;
  };
}

interface ShepherdErrorLike {
  code?: unknown;
  exitCode?: unknown;
  retryAfterSeconds?: unknown;
  rateLimitKind?: unknown;
  rateLimit?: { remaining?: unknown; resetAt?: unknown };
}

function normalizeExitCode(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 70;
}

function normalizePositiveFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function skipOsc(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c === 0x07) return i + 1;
    if (c === 0x1b && text.charCodeAt(i + 1) === 0x5c) return i + 2;
    i++;
  }
  return text.length;
}

function skipCsi(text: string, start: number): number {
  let i = start;
  while (i < text.length && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x3f) i++;
  while (i < text.length && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x2f) i++;
  if (i < text.length && text.charCodeAt(i) >= 0x40 && text.charCodeAt(i) <= 0x7e) return i + 1;
  return i;
}

function skipEscape(text: string, escIndex: number): number {
  const next = text.charCodeAt(escIndex + 1);
  if (next === 0x5b) return skipCsi(text, escIndex + 2);
  if (next === 0x5d) return skipOsc(text, escIndex + 2);
  return escIndex + (next >= 0x30 && next <= 0x7e ? 2 : 1);
}

function stripControlChars(text: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c === 0x1b) {
      i = skipEscape(text, i);
      continue;
    }
    if (c === 0x0a || c === 0x0d || c === 0x09) out.push(" ");
    else if (c >= 0x20 && c !== 0x7f) out.push(text[i] ?? "");
    i++;
  }
  return out.join("");
}

export function redactDiagnostic(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let result = stripControlChars(text)
    .replace(PEM_KEY_RE, "[redacted]")
    .replace(URL_USERINFO_RE, "$1[redacted]@")
    .replace(AUTH_HEADER_RE, "$1[redacted]")
    .replace(NAMED_SECRET_RE, "$1[redacted]")
    .replace(CREDENTIAL_ASSIGN_RE, "$1[redacted]")
    .replace(KNOWN_TOKEN_RE, "[redacted]");
  for (const [key, value] of Object.entries(env)) {
    if (value && value.length >= 8 && SENSITIVE_ENV_KEY_RE.test(key)) {
      result = result.replaceAll(value, "[redacted]");
    }
  }
  return result.replace(/\s+/g, " ").trim().slice(0, MAX_DIAGNOSTIC_CHARS);
}

function restoreEnv(key: string, previous: string | undefined): void {
  if (previous === undefined) Reflect.deleteProperty(process.env, key);
  else process.env[key] = previous;
}

function resolveImportSpecifier(apiUrl: string): string {
  if (apiUrl.startsWith("file:") || apiUrl.startsWith("data:")) return apiUrl;
  return pathToFileURL(resolve(apiUrl)).href;
}

function formatErrorPayload(err: unknown): string {
  const error = err as ShepherdErrorLike | null;
  const remaining = error?.rateLimit?.remaining;
  const resetRaw =
    typeof remaining === "number" && Number.isFinite(remaining) && remaining <= 0
      ? normalizePositiveFinite(error?.rateLimit?.resetAt)
      : undefined;
  const code =
    typeof error?.code === "string" && error.code.trim().length > 0
      ? redactDiagnostic(error.code)
      : undefined;
  const rawMessage = err instanceof Error ? err.message : typeof err === "string" ? err : undefined;
  const message = rawMessage ? redactDiagnostic(rawMessage) : undefined;
  return JSON.stringify({
    errorCode: normalizeExitCode(error?.exitCode),
    rateLimitKind:
      error?.rateLimitKind === "primary" || error?.rateLimitKind === "secondary"
        ? error.rateLimitKind
        : undefined,
    retryAfterSeconds: normalizePositiveFinite(error?.retryAfterSeconds),
    resetAt: resetRaw !== undefined ? Math.ceil(resetRaw) : undefined,
    ...(code ? { code } : {}),
    ...(message ? { message } : {}),
  });
}

export async function runShepherdWorker(apiUrl: string, prRef: string): Promise<string> {
  const specifier = resolveImportSpecifier(apiUrl);
  const prevCwd = process.cwd();
  const prevHome = process.env.HOME;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const prevGhConfigDir = process.env.GH_CONFIG_DIR;
  const emptyDir = mkdtempSync(join(realpathSync(tmpdir()), "pulse-shepherd-"));
  chmodSync(emptyDir, 0o700);
  try {
    // Preserve gh CLI auth config before isolating HOME so `gh auth token` still works
    // when neither GH_TOKEN nor GITHUB_TOKEN is set.
    if (!prevGhConfigDir) {
      if (prevXdg) process.env.GH_CONFIG_DIR = join(prevXdg, "gh");
      else if (prevHome) process.env.GH_CONFIG_DIR = join(prevHome, ".config", "gh");
    }
    process.env.HOME = emptyDir;
    process.env.XDG_CONFIG_HOME = join(emptyDir, ".config");
    process.chdir(emptyDir);

    const mod = (await import(specifier)) as ShepherdApiModule;
    // macOS Keychain needs the original home only in the gh auth token subprocess.
    const worker =
      process.platform === "darwin" && prevHome && isAbsolute(prevHome)
        ? { ghAuthHome: prevHome }
        : undefined;
    const result = await mod
      .createPrShepherd({ transport: "graphql", cwd: emptyDir })
      .status({ pr: prRef, reportResolvedThreadsSeparately: true }, worker);
    return JSON.stringify(result, (key, value) => (REDACTED_KEYS.has(key) ? undefined : value));
  } catch (err) {
    return formatErrorPayload(err);
  } finally {
    try {
      process.chdir(prevCwd);
    } catch {
      // Best-effort restore if previous working directory was removed.
    }
    restoreEnv("HOME", prevHome);
    restoreEnv("XDG_CONFIG_HOME", prevXdg);
    restoreEnv("GH_CONFIG_DIR", prevGhConfigDir);
    rmSync(emptyDir, { recursive: true, force: true });
  }
}

async function runCli(): Promise<void> {
  const apiUrl = process.argv[2];
  const prRef = process.argv[3];
  if (!apiUrl || !prRef) {
    process.stderr.write("Usage: shepherd-worker <api-url> <owner/repo#pr>\n");
    process.exit(2);
  }
  const output = await runShepherdWorker(apiUrl, prRef);
  process.stdout.write(output);
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(entry));
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  runCli().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${redactDiagnostic(msg)}\n`);
    process.exit(1);
  });
}
