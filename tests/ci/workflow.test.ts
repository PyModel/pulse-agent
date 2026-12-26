// SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { loadYamlDocument } from "../../src/core/ci-parser-yaml.js";
import { parseCIConfig } from "../../src/core/ci-parser.js";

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
      // The release job starts CI itself when it has no bot token.
      workflow_dispatch: null,
    });
    expect(verify.name).toBe("Verify");
    expect(verify["runs-on"]).toBe("ubuntu-latest");
    expect(verify["timeout-minutes"]).toBe(15);
    expect(verify.if).toBeUndefined();
    expect(verify["continue-on-error"]).toBeUndefined();
  });

  it("runs in full through Pulse itself", () => {
    const own = parseCIConfig(process.cwd(), "github").filter((job) => job.sourceFile === "ci.yml");
    expect(own.map((job) => [job.name, job.skipReason])).toEqual([["verify", null]]);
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

  it("pins setup actions on a single pure Node.js 24 toolchain (zero Python/Bun CI requirements)", () => {
    const setup = steps.filter((step) => step.uses !== undefined);
    expect(setup.map((step) => step.uses)).toEqual([
      expect.stringMatching(/^actions\/checkout@[0-9a-f]{40}$/),
      expect.stringMatching(/^actions\/setup-node@[0-9a-f]{40}$/),
    ]);
    expect(setup[1]?.with).toMatchObject({
      "node-version": expect.stringMatching(/^24\.\d+\.\d+$/),
    });
  });

  it("checks the PR engine source as well as its runtime tests", () => {
    const scripts = record.parse(JSON.parse(readFileSync("package.json", "utf8")).scripts);
    expect(scripts["check:pr"]).toBe(
      "npm --prefix packages/pr-engine run lint && npm --prefix packages/pr-engine run format:check && npm --prefix packages/pr-engine run typecheck",
    );
    expect(steps.filter((step) => step.run === "npm run check:pr")).toHaveLength(1);
  });

  it("runs the complete local verification chain without skipping or masking failures", () => {
    const manifest = z
      .object({ scripts: z.object({ verify: z.string(), "verify:fast": z.string() }) })
      .parse(JSON.parse(readFileSync("package.json", "utf8")));
    const expandedVerify = manifest.scripts.verify
      .split(" && ")
      .flatMap((cmd) =>
        cmd === "npm run verify:fast" ? manifest.scripts["verify:fast"].split(" && ") : [cmd],
      );
    const commands = steps.filter((step) => step.run !== undefined);
    expect(commands.map((step) => step.run)).toEqual([
      "npm ci --ignore-scripts --no-audit --no-fund",
      ...expandedVerify,
    ]);
    for (const step of steps) {
      expect(step.if).toBeUndefined();
      expect(step["continue-on-error"]).toBeUndefined();
    }
    for (const step of commands) expect(step["timeout-minutes"]).toBeGreaterThan(0);
  });
});
