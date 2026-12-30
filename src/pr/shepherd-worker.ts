// SPDX-License-Identifier: MIT
// Isolated PR Shepherd status worker (one-shot CLI and persistent `--session` NDJSON mode).
// Self-contained (node:* imports only) so Node 24 can execute src/pr/shepherd-worker.ts directly.
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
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
  createPrShepherd(options: { transport: "graphql" | "auto"; cwd?: string }): {
    status(
      input: {
        pr: string;
        reportResolvedThreadsSeparately: boolean;
        reportMinimizedCommentsSeparately: boolean;
      },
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

const normalizeExitCode = (value: unknown): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 70;
const normalizePositiveFinite = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

function stripControlChars(text: string): string {
  const esc = String.fromCharCode(0x1b);
  const bel = String.fromCharCode(0x07);
  return (
    text
      .replace(new RegExp(`${esc}\\][^${bel}${esc}]*(?:${bel}|${esc}\\\\|$)`, "g"), "")
      .replace(new RegExp(`${esc}\\[[0-?]*[ -/]*[@-~]`, "g"), "")
      .replace(new RegExp(`${esc}[ -~]`, "g"), "")
      .replace(/[\r\n\t]/g, " ")
      // oxlint-disable-next-line no-control-regex
      .replace(/[\x00-\x1f\x7f]/g, "")
  );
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

const restoreEnv = (key: string, prev: string | undefined) => {
  if (prev === undefined) Reflect.deleteProperty(process.env, key);
  else process.env[key] = prev;
};

const resolveImportSpecifier = (apiUrl: string): string =>
  apiUrl.startsWith("file:") || apiUrl.startsWith("data:")
    ? apiUrl
    : pathToFileURL(resolve(apiUrl)).href;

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

async function openIsolatedShepherd(apiUrl: string) {
  const prevCwd = process.cwd();
  const prevHome = process.env.HOME;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const prevGhConfigDir = process.env.GH_CONFIG_DIR;
  const prevStateDir = process.env.PR_SHEPHERD_STATE_DIR;
  const emptyDir = mkdtempSync(join(realpathSync(tmpdir()), "pulse-shepherd-"));
  chmodSync(emptyDir, 0o700);

  if (!prevGhConfigDir) {
    if (prevXdg) process.env.GH_CONFIG_DIR = join(prevXdg, "gh");
    else if (prevHome) process.env.GH_CONFIG_DIR = join(prevHome, ".config", "gh");
  }
  process.env.HOME = emptyDir;
  process.env.XDG_CONFIG_HOME = join(emptyDir, ".config");
  if (!prevStateDir) process.env.PR_SHEPHERD_STATE_DIR = join(emptyDir, ".state");
  process.chdir(emptyDir);

  const worker =
    process.platform === "darwin" && prevHome && isAbsolute(prevHome)
      ? { ghAuthHome: prevHome }
      : undefined;

  let client: ReturnType<ShepherdApiModule["createPrShepherd"]> | null = null;
  const query = async (prRef: string): Promise<string> => {
    try {
      if (!client) {
        const mod = (await import(resolveImportSpecifier(apiUrl))) as ShepherdApiModule;
        // Keep the monitor read-only and independent of checkout and user classification rules.
        writeFileSync(
          join(emptyDir, ".pr-shepherdrc.yml"),
          "version: 1\nclassify:\n  standard:\n    coderabbit-walkthrough: true\n",
          { flag: "wx", mode: 0o600 },
        );
        client = mod.createPrShepherd({ transport: "graphql", cwd: emptyDir });
      }
      const result = await client.status(
        {
          pr: prRef,
          reportResolvedThreadsSeparately: true,
          reportMinimizedCommentsSeparately: true,
        },
        worker,
      );
      return JSON.stringify(result, (key, value) => (REDACTED_KEYS.has(key) ? undefined : value));
    } catch (err) {
      return formatErrorPayload(err);
    }
  };

  const close = () => {
    try {
      process.chdir(prevCwd);
    } catch {
      // Best-effort restore.
    }
    restoreEnv("HOME", prevHome);
    restoreEnv("XDG_CONFIG_HOME", prevXdg);
    restoreEnv("GH_CONFIG_DIR", prevGhConfigDir);
    restoreEnv("PR_SHEPHERD_STATE_DIR", prevStateDir);
    rmSync(emptyDir, { recursive: true, force: true });
  };

  return { query, close };
}

export async function runShepherdWorker(apiUrl: string, prRef: string): Promise<string> {
  const session = await openIsolatedShepherd(apiUrl);
  try {
    return await session.query(prRef);
  } finally {
    session.close();
  }
}

async function runSessionLoop(apiUrl: string): Promise<void> {
  const session = await openIsolatedShepherd(apiUrl);
  const rl = createInterface({ input: process.stdin });
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      let req: { id?: number | string; pr?: string };
      try {
        req = JSON.parse(line) as { id?: number | string; pr?: string };
      } catch {
        continue;
      }
      const payload =
        typeof req.pr === "string" && req.pr
          ? await session.query(req.pr)
          : formatErrorPayload(new Error("Missing pr reference"));
      process.stdout.write(`${JSON.stringify({ id: req.id ?? 0, payload })}\n`);
    }
  } finally {
    rl.close();
    session.close();
  }
}

async function runCli(): Promise<void> {
  if (process.argv[2] === "--session" && process.argv[3]) {
    await runSessionLoop(process.argv[3]);
    return;
  }
  const apiUrl = process.argv[2];
  const prRef = process.argv[3];
  if (!apiUrl || !prRef) {
    process.stderr.write("Usage: shepherd-worker <api-url> <owner/repo#pr>\n");
    process.exit(2);
  }
  process.stdout.write(await runShepherdWorker(apiUrl, prRef));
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
