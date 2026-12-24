import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

// Some upstream fixtures intentionally retain state for subsequent commands.
// Isolate the entire suite, including any state left by a failed test.
const dir = mkdtempSync(join(realpathSync(tmpdir()), "pulse-tests-"));
const original = lstatSync(dir);
// Leave CPU headroom for subprocesses and the local HTTP fixtures.
const workers = Math.max(1, Math.min(8, Math.floor(availableParallelism() / 2)));
function run(cmd, args, cwd) {
  const result = spawnSync(cmd, args, {
    cwd,
    stdio: "inherit",
    env: { ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir },
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${cmd} tests failed: ${result.signal ?? result.status}`);
}
const failures = [];
try {
  run("python3", ["-B", "-m", "unittest", "discover", "-s", "tests"], "vendor/autonomous-pr");
  run(
    process.execPath,
    ["node_modules/vitest/vitest.mjs", "run", `--maxWorkers=${workers}`],
    "vendor/pr-shepherd",
  );
} catch (error) {
  failures.push(error);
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
