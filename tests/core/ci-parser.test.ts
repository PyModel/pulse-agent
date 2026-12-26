// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CIParseError, parseCIConfig } from "../../src/core/ci-parser.js";
import { applyFilter } from "../../src/core/filter.js";

describe("parseCIConfig", () => {
  let tmp: string;
  let outside: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "pulse-parse-"));
    outside = mkdtempSync(join(tmpdir(), "pulse-parse-outside-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it.each([
    [
      ".gitlab-ci.yml",
      "variables: {NODE_OPTIONS: '--require=./evil.js'}\nunit: {script: [echo test]}",
    ],
    [".gitlab-ci.yml", "services: [postgres]\nunit: {script: [echo test]}"],
    [".gitlab-ci.yml", "unit: {variables: {GITLAB_TOKEN: secret}, script: [echo test]}"],
    [".gitlab-ci.yml", "unit: {variables: {DB_PASSWORD: secret}, script: [echo test]}"],
    [".gitlab-ci.yml", "unit: {variables: {REF: '$CI_COMMIT_SHA'}, script: [echo test]}"],
    [".gitlab-ci.yml", "unit: {before_script: [echo setup], script: [{step: task}]}"],
    [".gitlab-ci.yml", "unit: {when: manual, script: [echo publish]}"],
    [".gitlab-ci.yml", "unit: {script: [echo test, {bad: command}]}"],
    [
      "bitbucket-pipelines.yml",
      "pipelines: {default: [{step: {name: unit, script: [echo check, {pipe: task}]}}]}",
    ],
    [
      "bitbucket-pipelines.yml",
      "pipelines: {default: [{stage: {deployment: prod, steps: [{step: {name: unit, script: [echo publish]}}]}}]}",
    ],
  ])("refuses partial or guarded commands in %s", (file, source) => {
    writeFileSync(join(tmp, file), source);
    const jobs = parseCIConfig(tmp);
    expect(() => applyFilter(jobs, { only: ["unit"] })).toThrow(/unsupported/i);
  });

  describe("Containment and dangling symlinks (R19, R24)", () => {
    it("rejects escaping .github/workflows symlink without leaking external filenames (R19)", () => {
      writeFileSync(
        join(outside, "super-secret-workflow.yml"),
        "on: push\njobs:\n  test:\n    steps:\n      - run: echo leaked\n",
      );
      mkdirSync(join(tmp, ".github"), { recursive: true });
      symlinkSync(outside, join(tmp, ".github", "workflows"));
      let caught: Error | null = null;
      try {
        parseCIConfig(tmp, "github");
      } catch (err) {
        caught = err as Error;
      }
      expect(caught).toBeInstanceOf(CIParseError);
      expect(caught?.message).not.toContain("super-secret-workflow");
    });

    it("fails closed on dangling symlinks for GitLab, Bitbucket, and GitHub (R24)", () => {
      symlinkSync(join(outside, "missing.yml"), join(tmp, ".gitlab-ci.yml"));
      expect(() => parseCIConfig(tmp, "gitlab")).toThrow(CIParseError);
      rmSync(join(tmp, ".gitlab-ci.yml"), { force: true });

      symlinkSync(join(outside, "missing-bb.yml"), join(tmp, "bitbucket-pipelines.yml"));
      expect(() => parseCIConfig(tmp, "bitbucket")).toThrow(CIParseError);
      rmSync(join(tmp, "bitbucket-pipelines.yml"), { force: true });

      mkdirSync(join(tmp, ".github"), { recursive: true });
      symlinkSync(join(outside, "missing-dir"), join(tmp, ".github", "workflows"));
      expect(() => parseCIConfig(tmp, "github")).toThrow(CIParseError);

      rmSync(join(tmp, ".github", "workflows"), { force: true });
      mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
      symlinkSync(join(outside, "missing-wf.yml"), join(tmp, ".github", "workflows", "ci.yml"));
      expect(() => parseCIConfig(tmp, "github")).toThrow(CIParseError);
    });
  });

  describe("GitLab CI", () => {
    it("parses jobs ordered by stage with single-shell mode and rawId", () => {
      writeFileSync(
        join(tmp, ".gitlab-ci.yml"),
        `
stages:
  - build
  - test

build:wheel:
  stage: build
  script:
    - uv build

lint:
  stage: test
  script:
    - ruff check .
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs).toHaveLength(2);
      expect(jobs[0]?.name).toBe("build:wheel");
      expect(jobs[0]?.rawId).toBe("build:wheel");
      expect(jobs[0]?.stage).toBe("build");
      expect(jobs[0]?.shellMode).toBe("single-shell");
      expect(jobs[1]?.name).toBe("lint");
      expect(jobs[1]?.rawId).toBe("lint");
      expect(jobs[1]?.stage).toBe("test");
      expect(jobs[1]?.shellMode).toBe("single-shell");
    });

    it("ignores reserved keys and extracts safe static variables (EN1)", () => {
      writeFileSync(
        join(tmp, ".gitlab-ci.yml"),
        `
stages:
  - test
variables:
  FOO: bar
  RETRIES: 2
default:
  image: python:3.12
lint:
  stage: test
  variables:
    FOO: override
    STRICT: true
  script:
    - ruff check .
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.name).toBe("lint");
      expect(jobs[0]?.skipReason).toBeNull();
      expect(jobs[0]?.env).toEqual({ FOO: "override", RETRIES: "2", STRICT: "true" });
    });

    it("ignores hidden templates", () => {
      writeFileSync(
        join(tmp, ".gitlab-ci.yml"),
        `
.template:
  script:
    - echo template
test:
  script:
    - echo test
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.name).toBe("test");
    });

    it("inherits top-level image and overrides at job level", () => {
      writeFileSync(
        join(tmp, ".gitlab-ci.yml"),
        `
image: python:3.12
a:
  script:
    - pytest
b:
  image: node:20
  script:
    - npm test
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs[0]?.image).toBe("python:3.12");
      expect(jobs[1]?.image).toBe("node:20");
    });

    it("inherits default.image and default.before_script and supports before_script: [] override (EN1)", () => {
      writeFileSync(
        join(tmp, ".gitlab-ci.yml"),
        `
default:
  image: python:3.12
  before_script:
    - echo default-setup
a:
  script:
    - pytest
b:
  before_script: []
  script:
    - ruff check .
c:
  before_script:
    - echo custom-setup
  script:
    - mypy .
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs).toHaveLength(3);
      expect(jobs[0]?.image).toBe("python:3.12");
      expect(jobs[0]?.script).toEqual(["echo default-setup", "pytest"]);
      expect(jobs[0]?.skipReason).toBeNull();
      expect(jobs[1]?.script).toEqual(["ruff check ."]);
      expect(jobs[1]?.skipReason).toBeNull();
      expect(jobs[2]?.script).toEqual(["echo custom-setup", "mypy ."]);
      expect(jobs[2]?.skipReason).toBeNull();
    });

    it("merges top-level before_script and allows job override", () => {
      writeFileSync(
        join(tmp, ".gitlab-ci.yml"),
        `
before_script:
  - echo global
a:
  script:
    - echo a
b:
  before_script:
    - echo local
  script:
    - echo b
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs[0]?.script).toEqual(["echo global", "echo a"]);
      expect(jobs[1]?.script).toEqual(["echo local", "echo b"]);
    });

    it("supports local extends inheritance, ordered merges, cycles, depth cap, and missing templates (EN1)", () => {
      writeFileSync(
        join(tmp, ".gitlab-ci.yml"),
        `
.base:
  stage: build
  image: node:20
  before_script:
    - npm ci
  variables:
    MODE: base
    KEEP: "1"
  script:
    - npm test
.override:
  variables:
    MODE: override
unit:
  extends:
    - .base
    - .override
missing_ref:
  extends: .does_not_exist
  script:
    - echo hi
.cycle_a:
  extends: .cycle_b
  script: [echo a]
.cycle_b:
  extends: .cycle_a
cyclic:
  extends: .cycle_a
`,
      );
      const jobs = parseCIConfig(tmp);
      const unit = jobs.find((j) => j.name === "unit");
      expect(unit?.skipReason).toBeNull();
      expect(unit?.stage).toBe("build");
      expect(unit?.image).toBe("node:20");
      expect(unit?.script).toEqual(["npm ci", "npm test"]);
      expect(unit?.env).toEqual({ MODE: "override", KEEP: "1" });

      const missing = jobs.find((j) => j.name === "missing_ref");
      expect(missing?.skipReason).toMatch(/extends/i);

      const cyclic = jobs.find((j) => j.name === "cyclic");
      expect(cyclic?.skipReason).toMatch(/circular/i);
    });

    it("blocks !reference and custom YAML tags without flattening commands (R20)", () => {
      writeFileSync(
        join(tmp, ".gitlab-ci.yml"),
        `
.base:
  script:
    - echo from-base
ref_job:
  script:
    - !reference [.base, script]
    - echo after
clean_job:
  script:
    - echo clean
.ref_tpl:
  script:
    - !reference [.base, script]
inherited_ref:
  extends: .ref_tpl
`,
      );
      const jobs = parseCIConfig(tmp);
      const refJob = jobs.find((j) => j.name === "ref_job");
      const cleanJob = jobs.find((j) => j.name === "clean_job");
      const inherited = jobs.find((j) => j.name === "inherited_ref");

      expect(refJob?.skipReason).toContain("!reference");
      expect(refJob?.script).not.toContain(".base");
      expect(refJob?.script).not.toContain("script");
      expect(cleanJob?.skipReason).toBeNull();
      expect(cleanJob?.script).toEqual(["echo clean"]);
      expect(inherited?.skipReason).toContain("!reference");
      expect(inherited?.script).toEqual([]);
    });

    it("propagates !reference in default.before_script only to jobs inheriting it (R20)", () => {
      writeFileSync(
        join(tmp, ".gitlab-ci.yml"),
        `
.base:
  before_script:
    - echo init
default:
  before_script:
    - !reference [.base, before_script]
inherits_default:
  script:
    - echo test
overrides_default:
  before_script: []
  script:
    - echo test
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs.find((j) => j.name === "inherits_default")?.skipReason).toContain("!reference");
      expect(jobs.find((j) => j.name === "overrides_default")?.skipReason).toBeNull();
    });

    it("guards release, secrets, id_tokens, spec, and reports run before empty script (R21, R22)", () => {
      writeFileSync(
        join(tmp, ".gitlab-ci.yml"),
        `
run_only:
  run:
    - name: step1
      step: ./steps/build
release_job:
  release:
    tag_name: v1.0.0
  script:
    - echo release
secrets_job:
  secrets:
    DATABASE_PASSWORD:
      vault: prod/db@ops
  script:
    - echo test
oidc_job:
  id_tokens:
    MY_TOKEN:
      aud: https://example.com
  script:
    - echo test
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs.find((j) => j.name === "run_only")?.skipReason).toBe("Unsupported CI field: run");
      expect(jobs.find((j) => j.name === "release_job")?.skipReason).toBe(
        "Unsupported CI field: release",
      );
      expect(jobs.find((j) => j.name === "secrets_job")?.skipReason).toBe(
        "Unsupported CI field: secrets",
      );
      expect(jobs.find((j) => j.name === "oidc_job")?.skipReason).toBe(
        "Unsupported CI field: id_tokens",
      );

      writeFileSync(
        join(tmp, ".gitlab-ci.yml"),
        "spec:\n  inputs:\n    env: {}\ntest:\n  script:\n    - echo ok\n",
      );
      const specJobs = parseCIConfig(tmp);
      expect(specJobs[0]?.skipReason).toBe("Unsupported CI field: spec");
    });

    it("skips jobs without script key", () => {
      writeFileSync(
        join(tmp, ".gitlab-ci.yml"),
        `
deploy:
  environment: production
test:
  script:
    - pytest
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.name).toBe("test");
    });

    it("uses default stage test when none specified", () => {
      writeFileSync(
        join(tmp, ".gitlab-ci.yml"),
        `
lint:
  script:
    - ruff check .
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs[0]?.stage).toBe("test");
    });

    it("handles image as object with name", () => {
      writeFileSync(
        join(tmp, ".gitlab-ci.yml"),
        `
image:
  name: python:3.12
  entrypoint: [""]
test:
  script:
    - pytest
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs[0]?.image).toBe("python:3.12");
    });
  });

  describe("GitHub Actions", () => {
    it.each(["if: false", "working-directory: subdir", "env: { MODE: release }", "shell: pwsh"])(
      "blocks unsupported step semantics %s on selected jobs",
      (field) => {
        mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
        writeFileSync(
          join(tmp, ".github", "workflows", "ci.yml"),
          `jobs:\n  test:\n    steps:\n      - run: echo verify\n      - run: echo publish\n        ${field}\n`,
        );
        const jobs = parseCIConfig(tmp);
        expect(() => applyFilter(jobs, { only: ["test"] })).toThrow(/unsupported/i);
        expect(applyFilter(jobs, { only: ["lint"] })[0]?.skipReason).toBeTruthy();
      },
    );

    it("extracts run commands with per-step shellMode and rawId (EN1, R89)", () => {
      mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
      writeFileSync(
        join(tmp, ".github", "workflows", "ci.yml"),
        `
name: CI
on: [push, pull_request, workflow_dispatch]
permissions:
  contents: read
  checks: none
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm install
      - run: npm test
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.name).toBe("test");
      expect(jobs[0]?.rawId).toBe("test");
      expect(jobs[0]?.shellMode).toBe("per-step");
      expect(jobs[0]?.skipReason).toBeNull();
      expect(jobs[0]?.script).toEqual(["npm install", "npm test"]);
    });

    it("extracts safe defaults.run.working-directory and workflow/job env (EN1)", () => {
      mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
      writeFileSync(
        join(tmp, ".github", "workflows", "ci.yml"),
        `
on: push
env:
  NODE_ENV: test
  RETRIES: 2
defaults:
  run:
    working-directory: packages/core
    shell: bash
jobs:
  unit:
    runs-on: ubuntu-latest
    env:
      RETRIES: 3
      VERBOSE: false
    steps:
      - run: bun test
  web:
    runs-on: ubuntu-latest
    defaults:
      run:
        working-directory: packages/web
    steps:
      - run: bun test
  uniform_step_dir:
    runs-on: ubuntu-latest
    steps:
      - run: bun install
        working-directory: apps/cli
      - run: bun test
        working-directory: apps/cli
`,
      );
      const jobs = parseCIConfig(tmp);
      const unit = jobs.find((j) => j.name === "unit");
      const web = jobs.find((j) => j.name === "web");
      const uniform = jobs.find((j) => j.name === "uniform_step_dir");

      expect(unit?.skipReason).toBeNull();
      expect(unit?.workingDir).toBe("packages/core");
      expect(unit?.env).toEqual({ NODE_ENV: "test", RETRIES: "3", VERBOSE: "false" });
      expect(web?.skipReason).toBeNull();
      expect(web?.workingDir).toBe("packages/web");
      expect(uniform?.skipReason).toBeNull();
      expect(uniform?.workingDir).toBe("apps/cli");
    });

    it("rejects unsafe working-directory and dynamic/blocked workflow env (EN1)", () => {
      mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
      writeFileSync(
        join(tmp, ".github", "workflows", "bad-dir.yml"),
        `
on: push
jobs:
  escape:
    defaults:
      run:
        working-directory: ../outside
    steps:
      - run: echo hi
  abs_dir:
    defaults:
      run:
        working-directory: /tmp
    steps:
      - run: echo hi
  expr_dir:
    defaults:
      run:
        working-directory: \${{ inputs.dir }}
    steps:
      - run: echo hi
  bad_env:
    env:
      SECRET_VAL: \${{ secrets.TOKEN }}
    steps:
      - run: echo hi
  blocked_env:
    env:
      NODE_OPTIONS: --require=./evil.js
    steps:
      - run: echo hi
`,
      );
      const jobs = parseCIConfig(tmp, "github");
      for (const job of jobs) {
        expect(job.skipReason).toMatch(/unsupported/i);
      }
    });

    it("guards on triggers, Windows/macOS runs-on, and write permissions (R21)", () => {
      mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
      writeFileSync(
        join(tmp, ".github", "workflows", "release.yml"),
        "on: release\njobs:\n  rel:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo release\n",
      );
      writeFileSync(
        join(tmp, ".github", "workflows", "dispatch.yml"),
        "on:\n  workflow_dispatch: {}\n  schedule:\n    - cron: '0 0 * * *'\njobs:\n  nightly:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo nightly\n",
      );
      writeFileSync(
        join(tmp, ".github", "workflows", "os.yml"),
        "on: push\njobs:\n  win:\n    runs-on: windows-latest\n    steps:\n      - run: echo win\n  mac:\n    runs-on: macos-latest\n    steps:\n      - run: echo mac\n  priv:\n    runs-on: ubuntu-latest\n    permissions:\n      id-token: write\n    steps:\n      - run: echo oidc\n",
      );

      const linuxJobs = parseCIConfig(tmp, "github", { hostPlatform: "linux" });
      expect(linuxJobs.find((j) => j.name === "rel")?.skipReason).toContain("release");
      expect(linuxJobs.find((j) => j.name === "nightly")?.skipReason).toContain(
        "workflow_dispatch",
      );
      expect(linuxJobs.find((j) => j.name === "win")?.skipReason).toContain("windows");
      expect(linuxJobs.find((j) => j.name === "mac")?.skipReason).toContain("macos");
      expect(linuxJobs.find((j) => j.name === "priv")?.skipReason).toContain("permissions");

      const darwinJobs = parseCIConfig(tmp, "github", { hostPlatform: "darwin" });
      expect(darwinJobs.find((j) => j.name === "win")?.skipReason).toContain("windows");
      expect(darwinJobs.find((j) => j.name === "mac")?.skipReason).toBeNull();
    });

    it("guards custom YAML tags in GitHub Actions workflows (R20)", () => {
      mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
      writeFileSync(
        join(tmp, ".github", "workflows", "ci.yml"),
        `
on: push
jobs:
  tagged:
    steps:
      - run: !custom echo bad
  clean:
    steps:
      - run: echo ok
`,
      );
      const jobs = parseCIConfig(tmp, "github");
      expect(jobs.find((j) => j.name === "tagged")?.skipReason).toBe(
        "Unsupported YAML tag: !custom",
      );
      expect(jobs.find((j) => j.name === "clean")?.skipReason).toBeNull();
    });

    it("skips jobs with only uses steps", () => {
      mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
      writeFileSync(
        join(tmp, ".github", "workflows", "ci.yml"),
        `
name: CI
on: push
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: some-action@v1
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs).toHaveLength(0);
    });

    it("extracts container image from string or object", () => {
      mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
      writeFileSync(
        join(tmp, ".github", "workflows", "ci.yml"),
        `
name: CI
on: push
jobs:
  a:
    runs-on: ubuntu-latest
    container: node:20
    steps:
      - run: npm test
  b:
    runs-on: ubuntu-latest
    container:
      image: node:22
    steps:
      - run: npm test
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs[0]?.image).toBe("node:20");
      expect(jobs[1]?.image).toBe("node:22");
    });

    it("disambiguates colliding job IDs while preserving rawId (R89)", () => {
      mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
      writeFileSync(
        join(tmp, ".github", "workflows", "ci.yml"),
        "jobs:\n  lint:\n    steps:\n      - run: echo lint\n  build:\n    steps:\n      - run: echo ci-build\n",
      );
      writeFileSync(
        join(tmp, ".github", "workflows", "release.yml"),
        "jobs:\n  build:\n    steps:\n      - run: echo rel-build\n",
      );
      const jobs = parseCIConfig(tmp, "github");
      expect(jobs.map((j) => j.name)).toEqual(["lint", "ci.yml:build", "release.yml:build"]);
      expect(jobs.map((j) => j.rawId)).toEqual(["lint", "build", "build"]);
      const selected = applyFilter(jobs, { only: ["lint"] });
      expect(selected.filter((j) => !j.skipReason).map((j) => j.name)).toEqual(["lint"]);
    });

    it("supports hardened timeout-minutes, actions/checkout persist-credentials: false, and host-matched actions/setup-node", () => {
      const hostMajor = process.versions.node.split(".")[0];
      mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
      writeFileSync(
        join(tmp, ".github", "workflows", "hardened.yml"),
        `
on: [push, pull_request]
permissions:
  contents: read
jobs:
  verify:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          persist-credentials: false
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce
        with:
          node-version: "${hostMajor}.0.0"
          package-manager-cache: false
      - timeout-minutes: 3
        run: echo ok
  bad_node:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: "16"
      - run: echo mismatch
  bad_checkout:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          repository: evil/other
      - run: echo bad
  bad_timeout:
    runs-on: ubuntu-latest
    timeout-minutes: 0
    steps:
      - run: echo bad
`,
      );
      const jobs = parseCIConfig(tmp, "github");
      const verify = jobs.find((j) => j.name === "verify");
      expect(verify?.skipReason).toBeNull();
      expect(verify?.timeoutSeconds).toBe(900);
      expect(verify?.stepTimeouts).toEqual([180]);
      expect(jobs.find((j) => j.name === "bad_node")?.skipReason).toContain("Unsupported Node.js");
      expect(jobs.find((j) => j.name === "bad_checkout")?.skipReason).toContain("uses");
      expect(jobs.find((j) => j.name === "bad_timeout")?.skipReason).toContain("timeout-minutes");

      // Self-host check against pulse-agent's own hardened .github/workflows/ci.yml
      const selfJobs = parseCIConfig(process.cwd(), "github");
      expect(selfJobs.length).toBeGreaterThanOrEqual(1);
      expect(selfJobs.every((j) => j.skipReason === null)).toBe(true);
    });
  });

  describe("Bitbucket Pipelines", () => {
    it("parses the default pipeline with single-shell mode and rawId", () => {
      writeFileSync(
        join(tmp, "bitbucket-pipelines.yml"),
        `
image: atlassian/default-image:3

pipelines:
  default:
    - step:
        name: Lint
        script:
          - bun install
          - bun run lint
    - step:
        name: Test
        script:
          - bun test
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs).toHaveLength(2);
      expect(jobs[0]?.name).toBe("Lint");
      expect(jobs[0]?.rawId).toBe("Lint");
      expect(jobs[0]?.stage).toBe("default");
      expect(jobs[0]?.shellMode).toBe("single-shell");
      expect(jobs[0]?.image).toBe("atlassian/default-image:3");
      expect(jobs[0]?.script).toEqual(["bun install", "bun run lint"]);
      expect(jobs[1]?.name).toBe("Test");
    });

    it("parses parallel steps as list and object form", () => {
      writeFileSync(
        join(tmp, "bitbucket-pipelines.yml"),
        `
pipelines:
  default:
    - parallel:
        - step:
            name: Lint
            script: [bun run lint]
        - step:
            name: Typecheck
            script: [bun run typecheck]
    - parallel:
        fail-fast: true
        steps:
          - step:
              name: A
              script: [echo a]
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs.map((j) => j.name)).toEqual(["Lint", "Typecheck", "A"]);
      expect(jobs.every((j) => j.stage === "default")).toBe(true);
    });

    it("recursively walks nested stage/parallel combinations and inherits guards (R23)", () => {
      writeFileSync(
        join(tmp, "bitbucket-pipelines.yml"),
        `
pipelines:
  default:
    - stage:
        name: Verify
        steps:
          - parallel:
              - step:
                  name: Unit
                  script: [bun test]
              - stage:
                  name: Sub
                  deployment: staging
                  steps:
                    - step:
                        name: Smoke
                        script: [bun run smoke]
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs).toHaveLength(2);
      expect(jobs[0]?.name).toBe("Unit");
      expect(jobs[0]?.stage).toBe("default:Verify");
      expect(jobs[0]?.skipReason).toBeNull();
      expect(jobs[1]?.name).toBe("Smoke");
      expect(jobs[1]?.stage).toBe("default:Verify:Sub");
      expect(jobs[1]?.skipReason).toBe("Unsupported CI field: deployment");
    });

    it("fails closed when Bitbucket nesting exceeds depth cap (R23)", () => {
      let nested = "- step:\n    name: Deep\n    script: [echo deep]";
      for (let i = 0; i < 20; i++) {
        const indented = nested
          .split("\n")
          .map((line) => `    ${line}`)
          .join("\n");
        nested = `- parallel:\n${indented}`;
      }
      const yaml = `pipelines:\n  default:\n${nested
        .split("\n")
        .map((line) => `    ${line}`)
        .join("\n")}\n`;
      writeFileSync(join(tmp, "bitbucket-pipelines.yml"), yaml);
      const jobs = parseCIConfig(tmp, "bitbucket");
      expect(jobs.some((j) => j.skipReason?.includes("depth"))).toBe(true);
    });

    it("guards pipelines.custom, pipelines.tags, and oidc: true (R21)", () => {
      writeFileSync(
        join(tmp, "bitbucket-pipelines.yml"),
        `
pipelines:
  default:
    - step:
        name: OidcStep
        oidc: true
        script: [echo oidc]
    - step:
        name: Safe
        oidc: false
        script: [echo ok]
  branches:
    main:
      - step:
          name: Deploy
          script: [./deploy.sh]
  pull-requests:
    '**':
      - step:
          name: PR Check
          script: [bun run test]
  tags:
    'v*':
      - step:
          name: ReleaseTag
          script: [./release.sh]
  custom:
    nightly:
      - step:
          name: Nightly
          script: [bun run e2e]
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs.find((j) => j.name === "OidcStep")?.skipReason).toContain("oidc");
      expect(jobs.find((j) => j.name === "Safe")?.skipReason).toBeNull();
      expect(jobs.find((j) => j.name === "ReleaseTag")?.skipReason).toContain("tags");
      expect(jobs.find((j) => j.name === "Nightly")?.skipReason).toContain("custom");
      expect(jobs.map((j) => j.stage)).toContain("custom:nightly");
      expect(jobs.map((j) => j.stage)).toContain("pull-requests:**");
    });

    it("per-step image overrides top-level and deduplicates names preserving rawId (R89)", () => {
      writeFileSync(
        join(tmp, "bitbucket-pipelines.yml"),
        `
image: node:18
pipelines:
  default:
    - step:
        name: Build
        image: node:20
        script: [npm run build]
  branches:
    main:
      - step:
          name: Build
          script: [npm run build]
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs[0]?.image).toBe("node:20");
      expect(jobs[1]?.image).toBe("node:18");
      expect(jobs.map((j) => j.name)).toEqual(["Build", "Build-2"]);
      expect(jobs.map((j) => j.rawId)).toEqual(["Build", "Build"]);
    });

    it("skips steps without script and gives unnamed steps fallback indexes", () => {
      writeFileSync(
        join(tmp, "bitbucket-pipelines.yml"),
        `
pipelines:
  default:
    - step:
        name: NoOp
        caches: [node]
    - step:
        script: [echo 1]
    - step:
        script: [echo 2]
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs.map((j) => j.name)).toEqual(["step-0", "step-1"]);
    });
  });

  describe("Array-as-mapping rejection (R22)", () => {
    it("ignores arrays in YAML mapping positions across all platforms", () => {
      writeFileSync(join(tmp, ".gitlab-ci.yml"), "- script:\n    - echo bogus\n");
      expect(parseCIConfig(tmp, "gitlab")).toEqual([]);

      mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
      writeFileSync(
        join(tmp, ".github", "workflows", "ci.yml"),
        "on: push\njobs:\n  - steps:\n      - run: echo bogus\n",
      );
      expect(parseCIConfig(tmp, "github")).toEqual([]);

      writeFileSync(
        join(tmp, "bitbucket-pipelines.yml"),
        "pipelines:\n  - step:\n      script: [echo bogus]\n",
      );
      expect(parseCIConfig(tmp, "bitbucket")).toEqual([]);

      writeFileSync(
        join(tmp, "bitbucket-pipelines.yml"),
        "pipelines:\n  branches:\n    - step:\n        script: [echo bogus]\n",
      );
      expect(parseCIConfig(tmp, "bitbucket")).toEqual([]);
    });
  });

  describe("platform filtering", () => {
    it("only parses requested platform", () => {
      writeFileSync(join(tmp, ".gitlab-ci.yml"), "test:\n  script:\n    - echo gl");
      mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
      writeFileSync(
        join(tmp, ".github", "workflows", "ci.yml"),
        "name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo gh",
      );
      writeFileSync(
        join(tmp, "bitbucket-pipelines.yml"),
        "pipelines:\n  default:\n    - step:\n        name: Check\n        script: [echo bb]",
      );

      expect(parseCIConfig(tmp, "gitlab").map((j) => j.script)).toEqual([["echo gl"]]);
      expect(parseCIConfig(tmp, "github").map((j) => j.script)).toEqual([["echo gh"]]);
      expect(parseCIConfig(tmp, "bitbucket").map((j) => j.script)).toEqual([["echo bb"]]);
    });
  });

  describe("error handling", () => {
    it("throws CIParseError on malformed YAML", () => {
      writeFileSync(join(tmp, ".gitlab-ci.yml"), "{ invalid yaml: [");
      expect(() => parseCIConfig(tmp)).toThrow(CIParseError);
    });

    it("returns empty array when no CI config found", () => {
      expect(parseCIConfig(tmp)).toEqual([]);
    });
  });
});
