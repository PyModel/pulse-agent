import { spawn } from "node:child_process";
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const cores = availableParallelism();
// Leave CPU headroom for subprocesses and the local HTTP fixtures.
const workers = Math.max(1, Math.min(8, Math.floor(cores / 2)));
const suites = [
  {
    cwd: "tests/gate-reference",
    command: "python3",
    args: () => ["-B", "-m", "unittest", "discover", "-s", "."],
  },
  {
    cwd: "packages/pr-engine",
    command: process.execPath,
    args(cwd) {
      // Resolve from the workspace so Bun can install Vitest locally or hoist it.
      const require = createRequire(resolve(cwd, "package.json"));
      const vitest = dirname(require.resolve("vitest/package.json"));
      return [join(vitest, "vitest.mjs"), "run", `--maxWorkers=${workers}`];
    },
  },
];

const active = new Set();
const failures = [];
let interrupted;
function interrupt(code) {
  if (interrupted) return;
  interrupted = code;
  // Each suite owns a POSIX process group, including workers that ignore SIGTERM.
  for (const pid of active) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") failures.push(error);
    }
  }
}

process.on("SIGHUP", () => interrupt(129));
process.on("SIGINT", () => interrupt(130));
process.on("SIGTERM", () => interrupt(143));

// Some test fixtures intentionally retain state for subsequent commands.
const root = mkdtempSync(join(realpathSync(tmpdir()), "pulse-tests-"));
const original = lstatSync(root);

function run({ cwd, command, args }) {
  return new Promise((resolve, reject) => {
    const temp = mkdtempSync(join(root, "suite-"));
    const child = spawn(command, args(cwd), {
      cwd,
      detached: true,
      stdio: "inherit",
      env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp },
    });
    if (child.pid) active.add(child.pid);
    // A failed spawn emits error before close. Join close on both paths.
    let failure;
    child.on("error", (error) => {
      failure ??= error;
    });
    child.once("close", (status, signal) => {
      active.delete(child.pid);
      if (failure) reject(failure);
      else if (status !== 0) reject(new Error(`${cwd} tests failed: ${signal ?? status}`));
      else resolve();
    });
  });
}

function cleanup() {
  const current = lstatSync(root);
  if (
    !current.isDirectory() ||
    current.dev !== original.dev ||
    current.ino !== original.ino ||
    realpathSync(root) !== root
  ) {
    throw new Error("Test directory ownership changed");
  }
  rmSync(root, { recursive: true });
}

const batches = cores >= 4 ? [suites] : suites.map((suite) => [suite]);
for (const batch of batches) {
  const results = await Promise.allSettled(batch.map(run));
  for (const result of results) {
    if (result.status === "rejected") failures.push(result.reason);
  }
  if (interrupted || failures.length) break;
}

try {
  cleanup();
} catch (error) {
  failures.push(error);
}
if (failures.length) {
  console.error(new AggregateError(failures, "PR suite or cleanup failed"));
}
process.exitCode = interrupted ?? (failures.length ? 1 : 0);
