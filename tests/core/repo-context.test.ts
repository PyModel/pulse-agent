// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { analyzeRepo } from "../../src/core/repo-context.js";

describe("analyzeRepo", () => {
  let tmp: string;
  let outside: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "pulse-repo-"));
    outside = mkdtempSync(join(tmpdir(), "pulse-repo-outside-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("detects Python project defaulting to uv", () => {
    writeFileSync(join(tmp, "pyproject.toml"), '[project]\nname = "foo"');
    const ctx = analyzeRepo(tmp);
    expect(ctx.languages).toContain("python");
    expect(ctx.packageManager).toBe("uv");
  });

  it("detects hatch from pyproject.toml before defaulting to uv unless uv.lock exists (R46)", () => {
    writeFileSync(
      join(tmp, "pyproject.toml"),
      '[build-system]\nrequires = ["hatchling"]\nbuild-backend = "hatchling.build"\n',
    );
    expect(analyzeRepo(tmp).packageManager).toBe("hatch");

    writeFileSync(join(tmp, "uv.lock"), "version = 1\n");
    expect(analyzeRepo(tmp).packageManager).toBe("uv");
  });

  it("detects JavaScript project", () => {
    writeFileSync(join(tmp, "package.json"), '{"name": "foo"}');
    const ctx = analyzeRepo(tmp);
    expect(ctx.languages).toContain("javascript");
  });

  it("detects multi-language project", () => {
    writeFileSync(join(tmp, "pyproject.toml"), '[project]\nname = "foo"');
    writeFileSync(join(tmp, "package.json"), '{"name": "foo"}');
    const ctx = analyzeRepo(tmp);
    expect(ctx.languages).toContain("python");
    expect(ctx.languages).toContain("javascript");
  });

  it("detects package manager from lock files", () => {
    writeFileSync(join(tmp, "package.json"), '{"name": "foo"}');
    writeFileSync(join(tmp, "bun.lockb"), "");
    const ctx = analyzeRepo(tmp);
    expect(ctx.packageManager).toBe("bun");
  });

  it("detects Go and Rust projects", () => {
    writeFileSync(join(tmp, "go.mod"), "module foo");
    expect(analyzeRepo(tmp)).toMatchObject({ languages: ["go"], packageManager: "go" });

    rmSync(join(tmp, "go.mod"));
    writeFileSync(join(tmp, "Cargo.toml"), '[package]\nname = "foo"');
    expect(analyzeRepo(tmp)).toMatchObject({ languages: ["rust"], packageManager: "cargo" });
  });

  it("detects TypeScript framework from tsconfig and pytest from pyproject.toml", () => {
    writeFileSync(join(tmp, "tsconfig.json"), "{}");
    writeFileSync(join(tmp, "pyproject.toml"), '[project.optional-dependencies]\ndev = ["pytest"]');
    const ctx = analyzeRepo(tmp);
    expect(ctx.frameworks).toContain("typescript");
    expect(ctx.frameworks).toContain("pytest");
  });

  it("detects oxlint, deno, just, biome.jsonc, and .ruff.toml (EN17)", () => {
    writeFileSync(join(tmp, "deno.jsonc"), "{}");
    writeFileSync(join(tmp, ".oxlintrc.json"), "{}");
    writeFileSync(join(tmp, "biome.jsonc"), "{}");
    writeFileSync(join(tmp, ".ruff.toml"), "");
    writeFileSync(join(tmp, "Justfile"), "default:\n  echo ok\n");

    const ctx = analyzeRepo(tmp);
    expect(ctx.languages).toContain("typescript");
    expect(ctx.packageManager).toBe("deno");
    expect(ctx.frameworks).toEqual(
      expect.arrayContaining(["deno", "oxlint", "biome", "ruff", "just"]),
    );
    expect(ctx.entryFiles).toEqual(
      expect.arrayContaining(["deno.jsonc", ".oxlintrc.json", "biome.jsonc", ".ruff.toml"]),
    );
    const justEntries = ctx.entryFiles.filter((f) => f.toLowerCase() === "justfile");
    expect(justEntries).toHaveLength(1);
  });

  it("detects oxlint from package.json devDependencies (EN17)", () => {
    writeFileSync(join(tmp, "package.json"), '{"devDependencies": {"oxlint": "^0.15.0"}}');
    expect(analyzeRepo(tmp).frameworks).toContain("oxlint");
  });

  it("guards non-object package.json, non-string scripts, and sanitizes/truncates script previews (R45)", () => {
    for (const raw of ["null", "[]", '"hello"', "42"]) {
      writeFileSync(join(tmp, "package.json"), raw);
      expect(() => analyzeRepo(tmp)).not.toThrow();
    }

    const longScript = `\x1b[31mvitest run\x1b[0m --token Authorization: Bearer secret_xyz_12345 ${"a".repeat(300)}`;
    writeFileSync(
      join(tmp, "package.json"),
      JSON.stringify({
        scripts: {
          test: longScript,
          lint: { bad: "object" },
        },
      }),
    );
    const ctx = analyzeRepo(tmp);
    const testEntry = ctx.entryFiles.find((e) => e.startsWith("package.json scripts.test: "));
    const lintEntry = ctx.entryFiles.find((e) => e.startsWith("package.json scripts.lint: "));
    expect(lintEntry).toBeUndefined();
    expect(testEntry).toBeDefined();
    const preview = (testEntry ?? "").replace("package.json scripts.test: ", "");
    expect(preview.length).toBeLessThanOrEqual(200);
    expect(preview).not.toContain("\x1b");
    expect(preview).not.toContain("secret_xyz_12345");
    expect(preview).toContain("vitest run");
  });

  it("does not leak external workflow filenames when .github/workflows escapes repoRoot (R19)", () => {
    writeFileSync(
      join(outside, "external-secret.yml"),
      "on: push\njobs:\n  test:\n    steps:\n      - run: echo ok\n",
    );
    mkdirSync(join(tmp, ".github"), { recursive: true });
    symlinkSync(outside, join(tmp, ".github", "workflows"));
    const ctx = analyzeRepo(tmp);
    expect(ctx.existingCIFile).toBeNull();
    expect(ctx.hasTestJobs).toBe(false);
  });

  it("delegates hasTestJobs across GitLab (ignoring hidden templates), GitHub (isolating bad YAML), and Bitbucket (R46)", () => {
    // GitLab hidden template does not count as a test job.
    writeFileSync(
      join(tmp, ".gitlab-ci.yml"),
      ".test_template:\n  script: [pytest]\ndeploy:\n  script: [./deploy.sh]\n",
    );
    let ctx = analyzeRepo(tmp);
    expect(ctx.ciPlatform).toBe("gitlab");
    expect(ctx.existingCIFile).toBe(".gitlab-ci.yml");
    expect(ctx.hasTestJobs).toBe(false);

    writeFileSync(join(tmp, ".gitlab-ci.yml"), "unit_test:\n  script: [pytest]\n");
    expect(analyzeRepo(tmp).hasTestJobs).toBe(true);
    rmSync(join(tmp, ".gitlab-ci.yml"));

    // GitHub isolates malformed sibling YAML files.
    mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
    writeFileSync(join(tmp, ".github", "workflows", "a-broken.yml"), "{ invalid: [");
    writeFileSync(
      join(tmp, ".github", "workflows", "b-valid.yml"),
      "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bun test\n",
    );
    ctx = analyzeRepo(tmp);
    expect(ctx.ciPlatform).toBe("github");
    expect(ctx.hasTestJobs).toBe(true);
    rmSync(join(tmp, ".github"), { recursive: true, force: true });

    // Bitbucket Pipelines test jobs detected.
    writeFileSync(
      join(tmp, "bitbucket-pipelines.yml"),
      "pipelines:\n  default:\n    - step:\n        name: Lint\n        script: [bun run lint]\n",
    );
    ctx = analyzeRepo(tmp);
    expect(ctx.ciPlatform).toBe("bitbucket");
    expect(ctx.existingCIFile).toBe("bitbucket-pipelines.yml");
    expect(ctx.hasTestJobs).toBe(true);
  });

  it("detects frameworks from package.json deps and collects entry files", () => {
    writeFileSync(
      join(tmp, "package.json"),
      '{"devDependencies": {"vitest": "^1.0.0", "typescript": "^5.0.0"}}',
    );
    writeFileSync(join(tmp, "tsconfig.json"), "{}");
    writeFileSync(join(tmp, "Makefile"), "all:");
    const ctx = analyzeRepo(tmp);
    expect(ctx.frameworks).toContain("vitest");
    expect(ctx.frameworks).toContain("typescript");
    expect(ctx.entryFiles).toContain("package.json");
    expect(ctx.entryFiles).toContain("tsconfig.json");
    expect(ctx.entryFiles).toContain("Makefile");
  });
});
