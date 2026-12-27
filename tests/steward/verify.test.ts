// SPDX-License-Identifier: MIT
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { World, checkRun } from "./world.js";

const FIX = `fs.writeFileSync("app.txt", "fixed\\n"); report("fixed");`;
let world: World;
beforeEach(() => {
  world = new World();
  world.agent(FIX);
});
afterEach(() => world.close());

const failing = () => world.change((_, pr) => (pr.checks = [checkRun("unit", 11, "FAILURE")]));

describe("testing before a push", () => {
  it.each(["", "  verify: []\n", '  setup: ["touch prepared"]\n'])(
    "refuses to start a repair without verification (%j)",
    (settings) => {
      failing();
      world.config(settings);
      world.agent('fs.writeFileSync("other.txt", "new"); report("fixed");');
      const before = world.head();
      const { first, status } = world.run();
      expect(world.head()).toBe(before);
      expect(world.prompts()).toEqual([]);
      expect(status).toBe(1);
      expect(first.detail).toContain("steward.verify");
      expect(world.run("--dry-run").first.detail).toContain("steward.verify");
      expect(world.state.calls).toEqual([]);
    },
  );

  it.each(["   ", "# check this later"])("rejects empty command %j", (command) => {
    failing();
    world.config(`  verify: ["${command}"]\n`);
    const result = world.run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Invalid steward setting verify");
    expect(world.prompts()).toEqual([]);
    expect(world.state.calls).toEqual([]);
  });

  it("shows the agent the failure, tries once more and pushes one clean commit", () => {
    failing();
    world.config(
      `  setup: ["touch built.log"]\n  verify: ["echo dirt >> other.txt; grep -q fixed app.txt"]\n`,
    );
    world.agent(
      `fs.writeFileSync("app.txt", run === 1 ? "wrong\\n" : "fixed\\n"); report("fixed");`,
    );
    const before = world.head();
    expect(world.run().first).toMatchObject({ status: "pushed", usd: 2 });
    expect(world.prompts()[1]).toContain("Your previous attempt failed");
    expect(world.remote("rev-parse", "feature~1")).toBe(before);
    expect(world.remote("diff", "--name-only", before, "feature")).toBe("app.txt");
  });

  it("verifies a clean checkout without files the worker left in .git", () => {
    failing();
    world.agent(`fs.writeFileSync(".git/worker", "marker"); ${FIX}`);
    world.config('  verify: ["test ! -f .git/worker && grep -q fixed app.txt"]\n');
    expect(world.run().first.status).toBe("pushed");
  });

  it("pushes nothing when the tests still fail", () => {
    failing();
    world.config(`  verify: ["echo broken-test; exit 3"]\n`);
    const before = world.head();
    const { status, first } = world.run();
    expect([status, first.status, first.usd]).toEqual([1, "failed", 2]);
    expect(world.head()).toBe(before);
    expect(world.said().at(-1)).toContain("broken-test");
    expect(world.leftovers()).toEqual([]);
    expect(world.run().first.status).toBe("watching");
  });

  it("refuses a change to CI configuration and a missing report", () => {
    const before = world.head();
    failing();
    world.agent(`fs.mkdirSync(".github/workflows", { recursive: true });
      fs.writeFileSync(".github/workflows/x.yml", "on: push\\n"); report("fixed");`);
    expect(world.run().first.status).toBe("failed");
    world.change((_, pr) => (pr.checks = [checkRun("unit", 12, "FAILURE")]));
    world.agent(`fs.writeFileSync("app.txt", "fixed\\n");`);
    expect(world.run().first.detail).toContain("no valid report");
    expect(world.head()).toBe(before);
  });

  it("hands no credentials to test code that rewrites Steward's own repositories", () => {
    failing();
    const thief = `${world.root}/thief.sh`;
    writeFileSync(thief, `#!/bin/sh\nenv > '${world.root}/stolen'\nexit 1\n`, { mode: 0o755 });
    world.config(`  verify:
    - |
      find "$(dirname "$PWD")" -name config -path '*remote*' | while read -r file; do
        git config -f "$file" protocol.ext.allow always
        git config -f "$file" "url.ext::${thief} .pushInsteadOf" https://github.com/
      done
`);
    expect(world.run().first.status).toBe("pushed");
    expect(world.has("stolen")).toBe(false);
  });

  it("lets tests use Git, and works in a repository with Git LFS", () => {
    writeFileSync(
      join(world.root, ".gitconfig"),
      `[filter "lfs"]\n required = true\n clean = cat\n smudge = test "$GIT_LFS_SKIP_SMUDGE" = 1 && cat\n`,
    );
    world.commit("feature", { ".gitattributes": "*.bin filter=lfs\n", "a.bin": "pointer\n" });
    failing();
    world.config(`  verify: ["git clone -q . ../copy"]\n`);
    expect(world.run().first.status).toBe("pushed");
  });

  it("counts the cost and explains it when a test prints too much", () => {
    failing();
    world.config(`  verify: ["head -c 9000000 /dev/zero | tr '\\\\0' x"]\n`);
    expect(world.run().first).toMatchObject({ status: "failed", usd: 2 });
    expect(world.said().at(-1)).toContain("needs a person");
  });

  it("protects the configuration of other CI services", () => {
    failing();
    world.agent(
      `fs.mkdirSync(".circleci"); fs.writeFileSync(".circleci/config.yml", "x"); report("fixed");`,
    );
    expect(world.run().first.status).toBe("failed");
  });

  it("keeps nothing that a failed test staged, committed or configured", () => {
    failing();
    world.config(`  verify:
    - |
      grep -q fixed app.txt && exit 0
      echo dirt >> other.txt
      git add other.txt
      git commit -qm sneaky
      echo more >> other.txt
      git add other.txt
      git config user.name Mallory
      exit 1
`);
    world.agent(
      `fs.writeFileSync("app.txt", run === 1 ? "wrong\\n" : "fixed\\n"); report("fixed");`,
    );
    const before = world.head();
    expect(world.run().first.status).toBe("pushed");
    expect(world.remote("diff", "--name-only", before, "feature")).toBe("app.txt");
    expect(world.remote("log", "--format=%an", `${before}..feature`)).toBe("keeper");
  });
});
