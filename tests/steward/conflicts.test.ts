// SPDX-License-Identifier: MIT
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

describe("conflicts", () => {
  const conflict = () => world.change((_, pr) => (pr.mergeable = "CONFLICTING"));

  it("merges the base branch and lets the agent resolve the conflict", () => {
    world.onMain({ "app.txt": "two\n" });
    conflict();
    world.config(`  verify: ["grep -q fixed app.txt"]\n`);
    world.agent(`if (run === 1) fs.copyFileSync("app.txt", root + "/seen");
      fs.writeFileSync("app.txt", run === 1 ? "wrong\\n" : "fixed\\n"); report("fixed");`);
    const before = world.head();
    expect(world.run().first.status).toBe("pushed");
    expect(world.read("seen")).toContain("<<<<<<<");
    expect(world.remote("log", "-1", "--format=%P", "feature")).toBe(
      `${before} ${world.remote("rev-parse", "main")}`,
    );
    expect(world.remote("log", "-1", "--format=%s", "feature")).toBe("Merge main into feature");
  });

  it("still records the merge when the branch keeps its own version", () => {
    world.onMain({ "app.txt": "two\n" });
    conflict();
    world.config('  verify: ["grep -qx broken app.txt"]\n');
    world.agent(`fs.writeFileSync("app.txt", "broken\\n"); report("fixed");`);
    expect(world.run().first.status).toBe("pushed");
    expect(world.remote("show", "feature:app.txt")).toBe("broken");
    expect(world.remote("merge-base", "main", "feature")).toBe(world.remote("rev-parse", "main"));
  });

  it("never pushes leftover conflict markers", () => {
    world.onMain({ "app.txt": "two\n" });
    conflict();
    world.agent(`fs.writeFileSync("note.txt", "x"); report("fixed");`);
    const before = world.head();
    expect(world.run().first).toMatchObject({ status: "failed" });
    expect(world.said().at(-1)).toContain("Conflict markers remain");
    expect(world.head()).toBe(before);
  });

  it("merges a clean base without the agent and keeps the merge apart from fixes", () => {
    world.onMain({ "new.txt": "new\n" });
    conflict();
    world.config('  verify: ["grep -qx new new.txt"]\n');
    expect(world.run().first).toMatchObject({ status: "pushed", usd: 0 });
    expect(world.prompts()).toEqual([]);
    expect(world.remote("show", "feature:new.txt")).toBe("new");

    world.onMain({ "new.txt": "newer\n" });
    failing();
    world.config(`  verify: ["grep -q fixed app.txt"]\n`);
    world.agent(
      `fs.writeFileSync("app.txt", run === 1 ? "wrong\\n" : "fixed\\n"); report("fixed");`,
    );
    expect(world.run().first.status).toBe("pushed");
    const parents = world.remote("log", "-2", "--format=%s %P", "--first-parent", "feature");
    const [fix = "", merge = ""] = parents.split("\n");
    expect(fix).toMatch(/^Repair the app [0-9a-f]{40}$/);
    expect(merge).toMatch(/^Merge main into feature [0-9a-f]{40} [0-9a-f]{40}$/);
  });

  it("rebuilds a generated file with its command", () => {
    world.commit("feature", { "app.txt": "one\n", "lock.txt": "ours\n" });
    world.onMain({ "lock.txt": "theirs\n" });
    conflict();
    world.config(
      `  verify: ["grep -qx rebuilt lock.txt"]\n  regenerate: { lock.txt: "cat lock.txt > seen; echo rebuilt > lock.txt" }\n`,
    );
    expect(world.run().first).toMatchObject({ status: "pushed", usd: 0 });
    expect(world.remote("show", "feature:lock.txt")).toBe("rebuilt");
    expect(world.remote("ls-tree", "--name-only", "feature")).not.toContain("seen");
  });

  it("updates a branch that is only behind when asked to", () => {
    world.onMain({ "new.txt": "new\n" });
    world.change((_, pr) => (pr.mergeStateStatus = "BEHIND"));
    expect(world.run().first.status).toBe("watching");
    world.config('  update_branch: behind\n  verify: ["grep -qx new new.txt"]\n');
    expect(world.run().first.status).toBe("pushed");
  });

  it("finds markers of the size that .gitattributes sets", () => {
    world.onMain({ ".gitattributes": "app.txt conflict-marker-size=10\n", "app.txt": "two\n" });
    conflict();
    world.commit("feature", { ".gitattributes": "app.txt conflict-marker-size=10\n" });
    world.agent(`fs.writeFileSync("note.txt", "x"); report("fixed");`);
    const before = world.head();
    expect(world.run().first.status).toBe("failed");
    expect(world.said().at(-1)).toContain("Conflict markers remain");
    expect(world.head()).toBe(before);
  });
});
