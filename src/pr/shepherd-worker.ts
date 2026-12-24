// SPDX-License-Identifier: MIT
// Typed worker entrypoint for read-only PR Shepherd status queries.
// Runs in an isolated child process so POSIX process-group SIGKILL interrupts hung network waits.
const REDACTED_KEYS = new Set([
  "body",
  "logExcerpt",
  "instructions",
  "summaryText",
  "humanMessage",
]);

interface ShepherdApiModule {
  createPrShepherd(options: { transport: "graphql" }): {
    status(input: { pr: string }): Promise<unknown>;
  };
}

interface ShepherdErrorLike {
  exitCode?: unknown;
  retryAfterSeconds?: unknown;
  rateLimit?: { remaining?: unknown; resetAt?: unknown };
}

function normalizeExitCode(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 70;
}

function normalizePositiveFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

async function runWorker(): Promise<void> {
  const apiUrl = process.argv[2];
  const prRef = process.argv[3];
  if (!apiUrl || !prRef) {
    process.stderr.write("Usage: shepherd-worker <api-url> <owner/repo#pr>\n");
    process.exit(2);
  }
  try {
    const mod = (await import(apiUrl)) as ShepherdApiModule;
    const result = await mod.createPrShepherd({ transport: "graphql" }).status({ pr: prRef });
    process.stdout.write(
      JSON.stringify(result, (key, value) => (REDACTED_KEYS.has(key) ? undefined : value)),
    );
  } catch (err) {
    const error = err as ShepherdErrorLike | null;
    const resetRaw =
      error?.rateLimit?.remaining === 0
        ? normalizePositiveFinite(error.rateLimit.resetAt)
        : undefined;
    process.stdout.write(
      JSON.stringify({
        errorCode: normalizeExitCode(error?.exitCode),
        retryAfterSeconds: normalizePositiveFinite(error?.retryAfterSeconds),
        resetAt: resetRaw !== undefined ? Math.ceil(resetRaw) : undefined,
      }),
    );
  }
}

runWorker().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
