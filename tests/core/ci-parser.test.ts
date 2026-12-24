// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CIParseError, parseCIConfig } from "../../src/core/ci-parser.js";
import { applyFilter } from "../../src/core/filter.js";

describe("parseCIConfig", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = join(tmpdir(), `pulse-parse-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tmp, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it.each([
    [
      ".gitlab-ci.yml",
      "variables: {MODE: prod}\nunit: {script: ['if [ \"$MODE\" = prod ]; then false; fi']}",
    ],
    [".gitlab-ci.yml", "services: [postgres]\nunit: {script: [echo test]}"],
    [".gitlab-ci.yml", "unit: {variables: {MODE: prod}, script: [echo test]}"],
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

  describe("GitLab CI", () => {
    it("parses jobs ordered by stage", () => {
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
      expect(jobs[0]?.stage).toBe("build");
      expect(jobs[1]?.name).toBe("lint");
      expect(jobs[1]?.stage).toBe("test");
    });

    it("ignores reserved keys", () => {
      writeFileSync(
        join(tmp, ".gitlab-ci.yml"),
        `
stages:
  - test
variables:
  FOO: bar
default:
  image: python:3.12
lint:
  stage: test
  script:
    - ruff check .
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.name).toBe("lint");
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

    it("inherits top-level image", () => {
      writeFileSync(
        join(tmp, ".gitlab-ci.yml"),
        `
image: python:3.12
test:
  script:
    - pytest
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs[0]?.image).toBe("python:3.12");
    });

    it("job image overrides top-level", () => {
      writeFileSync(
        join(tmp, ".gitlab-ci.yml"),
        `
image: python:3.12
test:
  image: node:20
  script:
    - npm test
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs[0]?.image).toBe("node:20");
    });

    it("inherits default image", () => {
      writeFileSync(
        join(tmp, ".gitlab-ci.yml"),
        `
default:
  image: python:3.12
test:
  script:
    - pytest
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs[0]?.image).toBe("python:3.12");
    });

    it("merges top-level before_script", () => {
      writeFileSync(
        join(tmp, ".gitlab-ci.yml"),
        `
before_script:
  - echo setup
test:
  script:
    - echo test
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs[0]?.script).toEqual(["echo setup", "echo test"]);
    });

    it("job before_script overrides global", () => {
      writeFileSync(
        join(tmp, ".gitlab-ci.yml"),
        `
before_script:
  - echo global
test:
  before_script:
    - echo local
  script:
    - echo test
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs[0]?.script).toEqual(["echo local", "echo test"]);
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
      "blocks unsupported semantics %s on selected jobs",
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

    it("extracts run commands from steps", () => {
      mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
      writeFileSync(
        join(tmp, ".github", "workflows", "ci.yml"),
        `
name: CI
on: push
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
      expect(jobs[0]?.script).toEqual(["npm install", "npm test"]);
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

    it("extracts container image", () => {
      mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
      writeFileSync(
        join(tmp, ".github", "workflows", "ci.yml"),
        `
name: CI
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    container: node:20
    steps:
      - run: npm test
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs[0]?.image).toBe("node:20");
    });

    it("extracts container image from object", () => {
      mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
      writeFileSync(
        join(tmp, ".github", "workflows", "ci.yml"),
        `
name: CI
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    container:
      image: node:20
    steps:
      - run: npm test
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs[0]?.image).toBe("node:20");
    });

    it("disambiguates colliding job IDs across multiple workflow files while keeping unique jobs bare", () => {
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
      const selected = applyFilter(jobs, { only: ["lint"] });
      expect(selected.filter((j) => !j.skipReason).map((j) => j.name)).toEqual(["lint"]);
    });
  });

  describe("Bitbucket Pipelines", () => {
    it("parses the default pipeline", () => {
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
      expect(jobs[0]?.stage).toBe("default");
      expect(jobs[0]?.image).toBe("atlassian/default-image:3");
      expect(jobs[0]?.script).toEqual(["bun install", "bun run lint"]);
      expect(jobs[1]?.name).toBe("Test");
    });

    it("parses parallel steps as list", () => {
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
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs).toHaveLength(2);
      expect(jobs.map((j) => j.name)).toEqual(["Lint", "Typecheck"]);
      expect(jobs.every((j) => j.stage === "default")).toBe(true);
    });

    it("parses parallel steps in object form (with fail-fast)", () => {
      writeFileSync(
        join(tmp, "bitbucket-pipelines.yml"),
        `
pipelines:
  default:
    - parallel:
        fail-fast: true
        steps:
          - step:
              name: A
              script: [echo a]
          - step:
              name: B
              script: [echo b]
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs.map((j) => j.name)).toEqual(["A", "B"]);
    });

    it("labels branch pipelines with 'branches:<pattern>'", () => {
      writeFileSync(
        join(tmp, "bitbucket-pipelines.yml"),
        `
pipelines:
  branches:
    main:
      - step:
          name: Deploy
          script: [./deploy.sh]
    'release/*':
      - step:
          name: Publish
          script: [./publish.sh]
  pull-requests:
    '**':
      - step:
          name: PR Check
          script: [bun run test]
  custom:
    nightly:
      - step:
          name: Nightly
          script: [bun run e2e]
`,
      );
      const jobs = parseCIConfig(tmp);
      const stages = jobs.map((j) => j.stage);
      expect(stages).toContain("branches:main");
      expect(stages).toContain("branches:release/*");
      expect(stages).toContain("pull-requests:**");
      expect(stages).toContain("custom:nightly");
    });

    it("per-step image overrides top-level", () => {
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
    - step:
        name: Lint
        script: [npm run lint]
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs[0]?.image).toBe("node:20");
      expect(jobs[1]?.image).toBe("node:18");
    });

    it("parses nested stages (Premium feature)", () => {
      writeFileSync(
        join(tmp, "bitbucket-pipelines.yml"),
        `
pipelines:
  default:
    - stage:
        name: Verify
        steps:
          - step:
              name: Lint
              script: [echo lint]
          - step:
              name: Test
              script: [echo test]
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs).toHaveLength(2);
      expect(jobs[0]?.stage).toBe("default:Verify");
      expect(jobs[1]?.stage).toBe("default:Verify");
    });

    it("disambiguates repeated step names across pipelines", () => {
      writeFileSync(
        join(tmp, "bitbucket-pipelines.yml"),
        `
pipelines:
  default:
    - step:
        name: Build
        script: [echo a]
  branches:
    main:
      - step:
          name: Build
          script: [echo b]
`,
      );
      const jobs = parseCIConfig(tmp);
      const names = jobs.map((j) => j.name);
      expect(names).toEqual(["Build", "Build-2"]);
    });

    it("skips steps without script", () => {
      writeFileSync(
        join(tmp, "bitbucket-pipelines.yml"),
        `
pipelines:
  default:
    - step:
        name: NoOp
        caches: [node]
`,
      );
      const jobs = parseCIConfig(tmp);
      expect(jobs).toHaveLength(0);
    });

    it("gives steps without a name a fallback index", () => {
      writeFileSync(
        join(tmp, "bitbucket-pipelines.yml"),
        `
pipelines:
  default:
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

  describe("platform filtering", () => {
    it("only parses gitlab when platform=gitlab", () => {
      writeFileSync(join(tmp, ".gitlab-ci.yml"), "test:\n  script:\n    - echo gl");
      mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
      writeFileSync(
        join(tmp, ".github", "workflows", "ci.yml"),
        "name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo gh",
      );
      const jobs = parseCIConfig(tmp, "gitlab");
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.script).toEqual(["echo gl"]);
    });

    it("only parses github when platform=github", () => {
      writeFileSync(join(tmp, ".gitlab-ci.yml"), "test:\n  script:\n    - echo gl");
      mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
      writeFileSync(
        join(tmp, ".github", "workflows", "ci.yml"),
        "name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo gh",
      );
      const jobs = parseCIConfig(tmp, "github");
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.script).toEqual(["echo gh"]);
    });

    it("only parses bitbucket when platform=bitbucket", () => {
      writeFileSync(join(tmp, ".gitlab-ci.yml"), "test:\n  script:\n    - echo gl");
      writeFileSync(
        join(tmp, "bitbucket-pipelines.yml"),
        "pipelines:\n  default:\n    - step:\n        name: Check\n        script: [echo bb]",
      );
      const jobs = parseCIConfig(tmp, "bitbucket");
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.script).toEqual(["echo bb"]);
    });
  });

  describe("error handling", () => {
    it("throws CIParseError on malformed YAML", () => {
      writeFileSync(join(tmp, ".gitlab-ci.yml"), "{ invalid yaml: [");
      expect(() => parseCIConfig(tmp)).toThrow(CIParseError);
    });

    it("returns empty array when no CI config found", () => {
      const jobs = parseCIConfig(tmp);
      expect(jobs).toEqual([]);
    });
  });
});
