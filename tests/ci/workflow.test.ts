// SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { loadYamlDocument } from "../../src/core/ci-parser-yaml.js";

const record = z.record(z.string(), z.unknown());
const { data } = loadYamlDocument(resolve(".github/workflows/ci.yml"), process.cwd());
const workflow = record.parse(data);
const jobs = record.parse(workflow.jobs);
const verify = record.parse(jobs.verify);
const steps = z.array(record).parse(verify.steps);

describe("GitHub verification workflow", () => {
  it("runs the required check on all PRs, merge candidates and main pushes", () => {
    expect(workflow.on).toEqual({
      pull_request: null,
      merge_group: { types: ["checks_requested"] },
      push: { branches: ["main"] },
    });
    expect(verify.name).toBe("Verify");
    expect(verify["runs-on"]).toBe("ubuntu-latest");
    expect(verify["timeout-minutes"]).toBe(15);
    expect(verify.if).toBeUndefined();
    expect(verify["continue-on-error"]).toBeUndefined();
  });

  it("only replaces older attempts for the same PR", () => {
    expect(workflow.concurrency).toEqual({
      group:
        "ci-${{ github.workflow }}-${{ github.event_name }}-${{ github.event.pull_request.number || github.run_id }}",
      "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
    });
  });

  it("checks out the event revision with read-only access and no saved credentials", () => {
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(verify.permissions).toBeUndefined();
    expect(steps[0]?.with).toEqual({ "persist-credentials": false });
  });

  it("pins all five setup actions and uses stable, explicit tool versions", () => {
    const setup = steps.filter((step) => step.uses !== undefined);
    expect(setup.map((step) => step.uses)).toEqual([
      expect.stringMatching(/^actions\/checkout@[0-9a-f]{40}$/),
      expect.stringMatching(/^actions\/setup-node@[0-9a-f]{40}$/),
      expect.stringMatching(/^oven-sh\/setup-bun@[0-9a-f]{40}$/),
      expect.stringMatching(/^pnpm\/action-setup@[0-9a-f]{40}$/),
      expect.stringMatching(/^actions\/setup-python@[0-9a-f]{40}$/),
    ]);
    expect(setup[1]?.with).toMatchObject({
      "node-version": expect.stringMatching(/^24\.\d+\.\d+$/),
    });
    expect(setup[2]?.with).toMatchObject({
      "bun-version": expect.stringMatching(/^\d+\.\d+\.\d+$/),
    });
    expect(setup[3]?.with).toMatchObject({ version: expect.stringMatching(/^12\.\d+\.\d+$/) });
    expect(setup[4]?.with).toMatchObject({
      "python-version": expect.stringMatching(/^3\.12\.\d+$/),
    });
  });

  it("checks the bundled Shepherd source as well as its runtime tests", () => {
    const scripts = record.parse(JSON.parse(readFileSync("package.json", "utf8")).scripts);
    expect(scripts["check:pr"]).toBe(
      "cd vendor/pr-shepherd && pnpm run lint && pnpm run format:check && pnpm run typecheck",
    );
    expect(steps.filter((step) => step.run === "bun run check:pr")).toHaveLength(1);
  });

  it("runs the complete local verification chain without skipping or masking failures", () => {
    const manifest = z
      .object({ scripts: z.object({ verify: z.string() }) })
      .parse(JSON.parse(readFileSync("package.json", "utf8")));
    const commands = steps.filter((step) => step.run !== undefined);
    expect(commands.map((step) => step.run)).toEqual([
      "bun install --frozen-lockfile --ignore-scripts",
      ...manifest.scripts.verify.split(" && "),
    ]);
    for (const step of steps) {
      expect(step.if).toBeUndefined();
      expect(step["continue-on-error"]).toBeUndefined();
    }
    for (const step of commands) expect(step["timeout-minutes"]).toBeGreaterThan(0);
  });
});
