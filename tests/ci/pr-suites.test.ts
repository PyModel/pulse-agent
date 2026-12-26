// SPDX-License-Identifier: MIT
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const scheduler = resolve("scripts/test-pr.mjs");

function run(cores: number, mode = "pass") {
  const root = mkdtempSync(join(tmpdir(), "pulse-scheduler-"));
  try {
    const scratch = join(root, "scratch");
    const engine = join(root, "packages/pr-engine");
    const vitest = join(mode === "hoisted" ? root : engine, "node_modules/vitest");
    mkdirSync(scratch);
    mkdirSync(engine, { recursive: true });
    writeFileSync(join(engine, "package.json"), '{"private":true}');
    mkdirSync(vitest, { recursive: true });
    const shim = join(root, "cores.mjs");
    writeFileSync(
      shim,
      `
      import os from "node:os";
      import { syncBuiltinESMExports } from "node:module";
      os.availableParallelism = () => ${cores};
      syncBuiltinESMExports();
    `,
    );
    const fixture = `
      const fs = process.getBuiltinModule("fs");
      const { TMPDIR, TMP, TEMP, MODE, ROOT } = process.env;
      if (TMPDIR !== TMP || TMP !== TEMP) process.exit(80);
      fs.writeFileSync(TMPDIR + "/state", "engine", { flag: "wx" });
      console.log("engine start", ...process.argv.slice(2));
      function finish() {
        if (fs.readFileSync(TMPDIR + "/state", "utf8") !== "engine") process.exit(81);
        console.log("engine finish");
        if (MODE === "fail" || MODE === "engine") process.exit(9);
      }
      if (MODE.startsWith("SIG")) {
        process.on(MODE, () => {});
        setTimeout(() => process.exit(82), 1500);
        if (process.ppid > 1) process.kill(process.ppid, MODE);
      } else if (MODE === "replace") {
        const root = process.getBuiltinModule("path").dirname(TMPDIR);
        fs.renameSync(root, ROOT + "/original");
        fs.mkdirSync(root);
        fs.writeFileSync(root + "/unrelated", "");
      } else finish();
    `;
    writeFileSync(
      join(vitest, "package.json"),
      JSON.stringify({ name: "vitest", exports: { "./package.json": "./package.json" } }),
    );
    if (mode !== "missing-cli") writeFileSync(join(vitest, "vitest.mjs"), fixture);
    const result = spawnSync(process.execPath, ["--import", shim, scheduler], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, PATH: root, TMPDIR: scratch, MODE: mode, ROOT: root },
      timeout: 5000,
    });
    expect(result.error).toBeUndefined();
    return { ...result, remaining: readdirSync(scratch) };
  } finally {
    rmSync(root, { recursive: true });
  }
}

describe("PR suite scheduler", () => {
  it.each([
    [1, 1],
    [4, 3],
    [32, 12],
  ])("scales isolated Vitest workers on %i cores and caps at 12", (cores, workers) => {
    const result = run(cores, "pass");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`engine start run --maxWorkers=${workers}`);
    expect(result.stdout).toContain("engine finish");
    expect(result.remaining).toEqual([]);
  });

  it("runs workspace tests when Vitest is hoisted to repository root", () => {
    const result = run(4, "hoisted");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("engine start run --maxWorkers=3");
    expect(result.remaining).toEqual([]);
  });

  it("fails cleanly when engine Vitest binary is missing", () => {
    const result = run(4, "missing-cli");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("vitest.mjs");
    expect(result.remaining).toEqual([]);
  });

  it("propagates engine failure and cleans up temporary directory", () => {
    const result = run(4, "engine");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("packages/pr-engine tests failed: 9");
    expect(result.remaining).toEqual([]);
  });

  it("fails without deleting a replacement temporary directory", () => {
    const result = run(3, "replace");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Test directory ownership changed");
    expect(result.remaining).toHaveLength(1);
  });

  it.each([
    { signal: "SIGHUP", status: 129 },
    { signal: "SIGINT", status: 130 },
    { signal: "SIGTERM", status: 143 },
  ])("stops active suites when only the scheduler receives $signal", ({ signal, status }) => {
    const result = run(4, signal);
    expect(result.remaining).toEqual([]);
    expect(result.status).toBe(status);
    expect(result.stderr).toContain("SIGKILL");
  });
});
