// SPDX-License-Identifier: MIT
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runProcess } from "../core/executor.js";

const here = dirname(fileURLToPath(import.meta.url));
const inDist = existsSync(resolve(here, "../package.json"));
const root = resolve(here, inDist ? ".." : "../..");
export const shepherd = resolve(root, "vendor/pr-shepherd/bin/index.mjs");
export const shepherdWorker = inDist
  ? resolve(here, "shepherd-worker.js")
  : existsSync(resolve(here, "shepherd-worker.ts"))
    ? resolve(here, "shepherd-worker.ts")
    : resolve(root, "dist/shepherd-worker.js");

export async function capture(
  binary: string,
  args: string[],
  signal: AbortSignal,
  env = process.env,
): Promise<string> {
  const result = await runProcess(binary, args, {
    cwd: process.cwd(),
    timeoutMs: 60_000,
    signal,
    env,
  });
  signal.throwIfAborted();
  if (result.timedOut) throw new Error(`${binary} timed out`);
  if (result.exitCode !== 0) throw new Error(`${binary} failed (exit ${result.exitCode})`);
  return result.stdout;
}

// Listen only on an existing subscription. Creating or deleting a subscription
// would turn a read-only watch into a remote write.
export async function waitForEvent(subscription: string, ms: number, signal: AbortSignal) {
  const result = await runProcess(
    "gh",
    ["event", "listen", "--subscription", subscription, "--timeout", `${Math.ceil(ms)}ms`],
    {
      cwd: process.cwd(),
      signal,
      timeoutMs: ms + 5000,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_HOST: "github.com" },
    },
  );
  signal.throwIfAborted();
  if (result.exitCode === 8) return;
  if (result.exitCode !== 0)
    throw new Error(`GitHub event listener failed (exit ${result.exitCode})`);
  if (!result.stdout.trim()) throw new Error("Empty GitHub event");
}
