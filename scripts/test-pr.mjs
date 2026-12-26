import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

// Some upstream fixtures intentionally retain state for subsequent commands.
// Isolate the entire suite, including any state left by a failed test.
const dir = mkdtempSync(join(realpathSync(tmpdir()), "pulse-tests-"));
const original = lstatSync(dir);
// Leave CPU headroom for subprocesses and the local HTTP fixtures.
const workers = Math.max(1, Math.min(8, Math.floor(availableParallelism() / 2)));
async function run(cmd, args, cwd) {
  const temp = mkdtempSync(join(dir, "suite-"));
  const child = spawn(cmd, args, {
    cwd,
    stdio: "inherit",
    env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp },
  });
  const [status, signal] = await once(child, "close");
  if (status !== 0) throw new Error(`${cwd} tests failed: ${signal ?? status}`);
}
const failures = [];
const gate = () =>
  run("python3", ["-B", "-m", "unittest", "discover", "-s", "tests"], "vendor/autonomous-pr");
const shepherd = () =>
  run(
    process.execPath,
    ["node_modules/vitest/vitest.mjs", "run", `--maxWorkers=${workers}`],
    "vendor/pr-shepherd",
  );
// On larger machines the independent gate fits alongside the capped worker pool.
// Join both suites before cleanup, including when one fails to start.
const suites = workers > 1 ? [gate(), shepherd()] : [gate().then(shepherd)];
for (const result of await Promise.allSettled(suites)) {
  if (result.status === "rejected") failures.push(result.reason);
}
try {
  const current = lstatSync(dir);
  if (
    !current.isDirectory() ||
    current.dev !== original.dev ||
    current.ino !== original.ino ||
    realpathSync(dir) !== dir
  )
    throw new Error("Test directory ownership changed");
  rmSync(dir, { recursive: true });
} catch (error) {
  failures.push(error);
}
if (failures.length) throw new AggregateError(failures, "PR suite or cleanup failed");
