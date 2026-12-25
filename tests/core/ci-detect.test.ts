// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectPlatform } from "../../src/core/ci-detect.js";

const CI_ENV_VARS = [
  "GITLAB_CI",
  "GITHUB_ACTIONS",
  "BITBUCKET_BUILD_NUMBER",
  "BITBUCKET_PIPELINE_UUID",
] as const;

describe("detectPlatform", () => {
  let tmp: string;
  let outside: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "pulse-detect-"));
    outside = mkdtempSync(join(tmpdir(), "pulse-detect-outside-"));
    for (const key of CI_ENV_VARS) Reflect.deleteProperty(process.env, key);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
    for (const key of CI_ENV_VARS) Reflect.deleteProperty(process.env, key);
  });

  it("detects GitLab from env var", () => {
    process.env.GITLAB_CI = "true";
    expect(detectPlatform()).toBe("gitlab");
  });

  it("detects GitHub from env var", () => {
    process.env.GITHUB_ACTIONS = "true";
    expect(detectPlatform()).toBe("github");
  });

  it("ignores falsy CI environment variable values (R102)", () => {
    for (const falsy of ["0", "false", "FALSE", " False ", "", "   "]) {
      for (const key of CI_ENV_VARS) Reflect.deleteProperty(process.env, key);
      process.env.GITHUB_ACTIONS = falsy;
      process.env.GITLAB_CI = falsy;
      process.env.BITBUCKET_BUILD_NUMBER = falsy;
      process.env.BITBUCKET_PIPELINE_UUID = falsy;
      expect(detectPlatform()).toBe("unknown");
    }
  });

  it("prefers repo file detection over ambient CI env vars", () => {
    process.env.GITHUB_ACTIONS = "true";
    writeFileSync(join(tmp, ".gitlab-ci.yml"), "stages: [test]");
    expect(detectPlatform(tmp)).toBe("gitlab");
  });

  it("falls back to env var when repo has multiple or no CI configs", () => {
    process.env.GITLAB_CI = "true";
    writeFileSync(join(tmp, ".gitlab-ci.yml"), "stages: [test]");
    mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
    writeFileSync(join(tmp, ".github", "workflows", "ci.yml"), "on: push\njobs: {}");
    expect(detectPlatform(tmp)).toBe("gitlab");
  });

  it("detects GitLab from file", () => {
    writeFileSync(join(tmp, ".gitlab-ci.yml"), "stages: [test]");
    expect(detectPlatform(tmp)).toBe("gitlab");
  });

  it("detects GitHub when .github/workflows contains a YAML workflow file", () => {
    mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
    writeFileSync(join(tmp, ".github", "workflows", "ci.yml"), "on: push\njobs: {}");
    expect(detectPlatform(tmp)).toBe("github");
  });

  it("returns unknown for empty .github/workflows or non-YAML contents (R102)", () => {
    mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
    expect(detectPlatform(tmp)).toBe("unknown");

    writeFileSync(join(tmp, ".github", "workflows", "README.md"), "# docs");
    mkdirSync(join(tmp, ".github", "workflows", "nested.yml"), { recursive: true });
    expect(detectPlatform(tmp)).toBe("unknown");
  });

  it("does not treat empty .github/workflows as ambiguous with .gitlab-ci.yml (R102)", () => {
    writeFileSync(join(tmp, ".gitlab-ci.yml"), "stages: [test]");
    mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
    expect(detectPlatform(tmp)).toBe("gitlab");
  });

  it("ignores escaping or broken .github/workflows symlinks (R102)", () => {
    writeFileSync(join(outside, "ci.yml"), "on: push\njobs: {}");
    mkdirSync(join(tmp, ".github"), { recursive: true });
    symlinkSync(outside, join(tmp, ".github", "workflows"));
    expect(detectPlatform(tmp)).toBe("unknown");

    rmSync(join(tmp, ".github", "workflows"), { force: true });
    symlinkSync(join(outside, "does-not-exist"), join(tmp, ".github", "workflows"));
    expect(detectPlatform(tmp)).toBe("unknown");
  });

  it("returns unknown when both GitLab and GitHub workflows exist", () => {
    writeFileSync(join(tmp, ".gitlab-ci.yml"), "stages: [test]");
    mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
    writeFileSync(join(tmp, ".github", "workflows", "ci.yaml"), "on: push\njobs: {}");
    expect(detectPlatform(tmp)).toBe("unknown");
  });

  it("returns unknown when neither exists", () => {
    expect(detectPlatform(tmp)).toBe("unknown");
  });

  it("returns unknown without repoRoot", () => {
    expect(detectPlatform()).toBe("unknown");
  });

  it("detects Bitbucket from BITBUCKET_BUILD_NUMBER or BITBUCKET_PIPELINE_UUID", () => {
    process.env.BITBUCKET_BUILD_NUMBER = "42";
    expect(detectPlatform()).toBe("bitbucket");

    Reflect.deleteProperty(process.env, "BITBUCKET_BUILD_NUMBER");
    process.env.BITBUCKET_PIPELINE_UUID = "{1234-5678}";
    expect(detectPlatform()).toBe("bitbucket");
  });

  it("detects Bitbucket from file", () => {
    writeFileSync(join(tmp, "bitbucket-pipelines.yml"), "pipelines: {default: []}");
    expect(detectPlatform(tmp)).toBe("bitbucket");
  });

  it("returns unknown when Bitbucket and GitLab both exist", () => {
    writeFileSync(join(tmp, ".gitlab-ci.yml"), "stages: [test]");
    writeFileSync(join(tmp, "bitbucket-pipelines.yml"), "pipelines: {default: []}");
    expect(detectPlatform(tmp)).toBe("unknown");
  });
});
