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
  exitCode?: number;
  retryAfterSeconds?: number;
  rateLimit?: { remaining?: number; resetAt?: number };
}

async function runWorker(): Promise<void> {
  const apiUrl = process.argv[2];
  const prRef = process.argv[3];
  if (!apiUrl || !prRef) {
    process.stderr.write("Usage: shepherd-worker <api-url> <owner/repo#pr>\n");
    process.exit(2);
  }
  const mod = (await import(apiUrl)) as ShepherdApiModule;
  try {
    const result = await mod.createPrShepherd({ transport: "graphql" }).status({ pr: prRef });
    process.stdout.write(
      JSON.stringify(result, (key, value) => (REDACTED_KEYS.has(key) ? undefined : value)),
    );
  } catch (err) {
    const error = err as ShepherdErrorLike | null;
    process.stdout.write(
      JSON.stringify({
        errorCode: error?.exitCode ?? 70,
        retryAfterSeconds: error?.retryAfterSeconds,
        resetAt: error?.rateLimit?.remaining === 0 ? error.rateLimit.resetAt : undefined,
      }),
    );
  }
}

void runWorker();
