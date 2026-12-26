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
    mkdirSync(join(root, "tests/gate-reference"), { recursive: true });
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
      const name = process.cwd().endsWith("gate-reference") ? "gate" : "engine";
      if (TMPDIR !== TMP || TMP !== TEMP) process.exit(80);
      fs.writeFileSync(TMPDIR + "/state", name, { flag: "wx" });
      console.log(name, "start", ...process.argv.slice(2));
      function finish() {
        if (fs.readFileSync(TMPDIR + "/state", "utf8") !== name) process.exit(81);
        console.log(name, "finish");
        if (MODE === "fail" || MODE === name) process.exit(9);
      }
      if (MODE.startsWith("SIG")) {
        process.on(MODE, () => {});
        setTimeout(() => process.exit(82), 1500);
        if (name === "engine" && process.ppid > 1) process.kill(process.ppid, MODE);
      } else if (MODE === "replace" && name === "engine") {
        const root = process.getBuiltinModule("path").dirname(TMPDIR);
        fs.renameSync(root, ROOT + "/original");
        fs.mkdirSync(root);
        fs.writeFileSync(root + "/unrelated", "");
      } else if (MODE === "parallel") {
        fs.writeFileSync(ROOT + "/" + name, "");
        const limit = setTimeout(() => process.exit(83), 2000);
        const wait = setInterval(() => {
          if (!fs.existsSync(ROOT + "/gate") || !fs.existsSync(ROOT + "/engine")) return;
          clearInterval(wait);
          clearTimeout(limit);
          finish();
        }, 5);
      } else finish();
    `;
    if (mode !== "missing") {
      writeFileSync(join(root, "python3"), `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
    }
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
    [4, 2],
    [32, 8],
  ])("overlaps isolated suites on %i cores and caps workers", (cores, workers) => {
    const result = run(cores, "parallel");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("gate start -B -m unittest discover -s .");
    expect(result.stdout).toContain(`engine start run --maxWorkers=${workers}`);
    expect(result.stdout.match(/finish/g)).toHaveLength(2);
    expect(result.remaining).toEqual([]);
  });

  it("runs the workspace tests when Bun hoists Vitest to the repository root", () => {
    const result = run(4, "hoisted");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("engine start run --maxWorkers=2");
    expect(result.remaining).toEqual([]);
  });

  it("keeps the gate result and fails when the engine test binary is missing", () => {
    const result = run(4, "missing-cli");
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("gate finish");
    expect(result.stderr).toContain("vitest.mjs");
    expect(result.remaining).toEqual([]);
  });

  it("runs serially on smaller hosts", () => {
    const result = run(3);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("gate finish\nengine start run --maxWorkers=1");
    expect(result.remaining).toEqual([]);
  });

  it("stops serial verification when the first suite fails", () => {
    const result = run(2, "gate");
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("engine start");
    expect(result.stderr).toContain("tests/gate-reference tests failed: 9");
    expect(result.remaining).toEqual([]);
  });

  it.each(["gate", "engine", "fail", "missing"])(
    "preserves %s failure and joins the other suite",
    (mode) => {
      const result = run(4, mode);
      expect(result.status).toBe(1);
      if (mode === "missing") expect(result.stderr).toContain("ENOENT");
      if (mode === "gate" || mode === "fail")
        expect(result.stderr).toContain("tests/gate-reference tests failed: 9");
      if (mode === "engine" || mode === "fail")
        expect(result.stderr).toContain("packages/pr-engine tests failed: 9");
      expect(result.stdout).toContain("engine finish");
      if (mode !== "missing") expect(result.stdout).toContain("gate finish");
      expect(result.remaining).toEqual([]);
    },
  );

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
