import { spawn } from "node:child_process";
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const cores = availableParallelism();
const workers = Math.max(1, Math.min(12, Math.floor(cores * 0.75)));
const engineDir = "packages/pr-engine";
const require = createRequire(resolve(engineDir, "package.json"));
const vitest = dirname(require.resolve("vitest/package.json"));

const active = new Set();
const failures = [];
let interrupted;

function interrupt(code) {
  if (interrupted) return;
  interrupted = code;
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

const root = mkdtempSync(join(realpathSync(tmpdir()), "pulse-tests-"));
const original = lstatSync(root);

function runEngineSuite() {
  return new Promise((resolveDone, reject) => {
    const temp = mkdtempSync(join(root, "suite-"));
    const child = spawn(
      process.execPath,
      [join(vitest, "vitest.mjs"), "run", `--maxWorkers=${workers}`],
      {
        cwd: engineDir,
        detached: true,
        stdio: "inherit",
        env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp },
      },
    );
    if (child.pid) active.add(child.pid);
    let failure;
    child.on("error", (error) => {
      failure ??= error;
    });
    child.once("close", (status, signal) => {
      active.delete(child.pid);
      if (failure) reject(failure);
      else if (status !== 0) reject(new Error(`${engineDir} tests failed: ${signal ?? status}`));
      else resolveDone();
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

try {
  await runEngineSuite();
} catch (error) {
  failures.push(error);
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
