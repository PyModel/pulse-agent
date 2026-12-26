import { main } from "./cli-parser.mts";
import { errorToExitCode } from "./exit-codes.mts";
import { formatCliError } from "./cli/error-format.mts";
import { appendEntry } from "./log/log-file.mts";

function formatCause(cause: unknown, seen = new Set<unknown>(), depth = 0): string {
  if (depth > 5 || seen.has(cause)) return "[circular or deep cause chain]";
  seen.add(cause);
  if (cause instanceof Error) {
    const stack = cause.stack ?? `${cause.message}`;
    const nested =
      cause.cause != null ? `\n  caused by: ${formatCause(cause.cause, seen, depth + 1)}` : "";
    return `${stack}${nested}`;
  }
  return String(cause);
}

export async function runEngineCli(args: string[]): Promise<void> {
  if (args[0] === "mcp") {
    try {
      const { runPrShepherdMcpStdio } = await import("./mcp/index.mts");
      await runPrShepherdMcpStdio();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`pulse engine mcp error: ${message}\n`);
      process.exitCode = 1;
    }
    return;
  }
  try {
    await main([process.execPath, "pulse engine", ...args]);
  } catch (err) {
    const msg = formatCliError(err);
    // The terminal gets the message only; the stack goes to the debug log (a no-op when it is off).
    appendEntry(`## Unhandled error\n\n\`\`\`\n${formatCause(err)}\n\`\`\`\n\n`);
    const causeStr = err instanceof Error && err.cause != null ? formatCause(err.cause) : null;
    process.stderr.write(
      `pulse engine error: ${msg}${causeStr !== null ? ` (cause: ${causeStr})` : ""}\n`,
    );
    process.exitCode = errorToExitCode(err);
  }
}
