// SPDX-License-Identifier: MIT
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { World, checkRun, person, thread } from "./world.js";

const FIX = `fs.writeFileSync("app.txt", "fixed\\n"); report("fixed");`;
let world: World;
beforeEach(() => {
  world = new World();
  world.config(
    '  verify: ["grep -q fixed app.txt || grep -q again app.txt"]\n  reply_and_resolve: true\n',
  );
  world.agent(FIX);
});
afterEach(() => world.close());

const failing = () => world.change((_, pr) => (pr.checks = [checkRun("unit", 11, "FAILURE")]));

describe("interruptions", () => {
  it("leaves the thread open after a later commit undoes the verified fix", () => {
    world.config('  verify: ["grep -q fixed app.txt"]\n  reply_and_resolve: true\n');
    world.change((state, pr) => {
      state.refuse = "resolve T1";
      pr.threads = [thread("T1", [[person("bob"), "Fix app.txt"]])];
    });
    expect(world.run().first.status).toBe("pushed");
    expect(world.state.prs[1].threads[0].isResolved).toBe(false);
    world.git("pull", "--quiet", "--ff-only", "origin", "feature");
    const undo = world.commit("feature", { "app.txt": "broken\n" });
    world.change((state) => (state.refuse = ""));
    const result = world.run();
    expect(world.head()).toBe(undo);
    expect(world.state.prs[1].threads[0].isResolved).toBe(false);
    expect(result.first.status).not.toBe("answered");
    expect(world.prompts()).toHaveLength(1);
  });

  it("never overwrites a push that lands during the work, and tries again after it", () => {
    world.say("bob", "/steward Rename it");
    world.agent(`${FIX}
      if (run === 1) require("node:child_process").execFileSync("git", ["-C", root + "/origin.git", "update-ref", "refs/heads/feature", "refs/heads/main"]);`);
    expect(world.run().first).toMatchObject({
      status: "waiting",
      detail: "Someone pushed in the meantime",
    });
    expect(world.head()).toBe(world.remote("rev-parse", "main"));
    expect(world.run().first.status).toBe("pushed");
    expect(world.prompts()[1]).toContain("Rename it");
  });

  it("does not push after a stop that arrives during the work", () => {
    failing();
    world.agent(`${FIX}
      const s = JSON.parse(fs.readFileSync(root + "/state.json"));
      s.prs[1].comments.push({ id: "S", databaseId: s.nextId++, body: "/steward stop", author: { __typename: "User", login: "bob" } });
      fs.writeFileSync(root + "/state.json", JSON.stringify(s));`);
    const before = world.head();
    expect(world.run().first).toMatchObject({ status: "waiting", detail: "bob stopped it" });
    expect(world.head()).toBe(before);
    expect(world.run().first.status).toBe("stopped");
  });

  it("cleans up after Ctrl+C and does the work next time", async () => {
    failing();
    world.agent(`if (run === 1) await new Promise((r) => setTimeout(r, 60000)); ${FIX}`);
    const child = world.start();
    const exit = new Promise((done) => child.on("exit", done));
    while (!world.has("prompt-1")) await delay(50);
    expect(world.state.prs[1].labels).toContain("pulse-steward-working");
    child.kill("SIGINT");
    expect(await exit).toBe(130);
    expect(world.state.prs[1].labels).toEqual(["pulse-steward-watching"]);
    expect(world.leftovers()).toEqual([]);
    expect(world.run().first.status).toBe("pushed");
  });

  it("says nothing more after a stop that arrives while it writes an answer", () => {
    world.change((_, pr) => (pr.threads = [thread("T1", [[person("bob"), "Why?"]])]));
    world.agent(`report("answered");
      const s = JSON.parse(fs.readFileSync(root + "/state.json"));
      s.prs[1].comments.push({ id: "S", databaseId: s.nextId++, body: "/steward stop", author: { __typename: "User", login: "bob" } });
      fs.writeFileSync(root + "/state.json", JSON.stringify(s));`);
    expect(world.run().first).toMatchObject({ status: "waiting", detail: "bob stopped it" });
    expect(world.state.prs[1].threads[0].comments.nodes).toHaveLength(1);
  });

  it("tries again after the agent crashed, without repeating its comment", () => {
    failing();
    world.agent(`if (run < 3) { console.error("no credit left"); process.exit(1); } ${FIX}`);
    const { first } = world.run();
    expect(first.status).toBe("failed");
    expect(first.detail).toContain("no credit left");
    expect(world.run().first.status).toBe("failed");
    expect(world.said()).toHaveLength(1);
    expect(world.run().first.status).toBe("pushed");
  });

  it("explains a missing agent before it touches anything", () => {
    failing();
    const { status, stderr } = world.run("--agent-cmd", "no-such-agent {prompt}");
    expect(status).toBe(2);
    expect(stderr).toContain("no-such-agent");
    expect(world.state.calls).toEqual([]);
  });

  it("repeats a refused push once, and gives up work only until someone asks again", () => {
    failing();
    const hook = join(world.root, "origin.git/hooks/pre-receive");
    writeFileSync(
      hook,
      `#!/bin/sh\ntest -e '${world.root}/once' || { touch '${world.root}/once'; exit 1; }\n`,
      { mode: 0o755 },
    );
    expect(world.run().first.status).toBe("pushed");
    writeFileSync(hook, "#!/bin/sh\necho rule-says-no >&2\nexit 1\n");
    world.change((_, pr) => (pr.checks = [checkRun("unit", 12, "FAILURE")]));
    world.agent(`fs.writeFileSync("app.txt", "again\\n"); report("fixed");`);
    expect(world.run().first.status).toBe("failed");
    expect(world.said().at(-1)).toContain("rule-says-no");
    expect(world.run().first.status).toBe("watching");
    writeFileSync(hook, "#!/bin/sh\n");
    world.say("bob", "/steward");
    expect(world.run().first.status).toBe("pushed");
  });

  it.each([
    ["the base branch", `pr.baseRefName = "other";`, "The base branch changed"],
    ["the description", `pr.body = "<!-- pulse-steward-disable -->";`, "turns Steward off"],
    ["the author's access", `s.permissions.alice = "read";`, "no write access"],
  ])("does not push when %s changes during the work", (_, edit, reason) => {
    failing();
    world.agent(`${FIX}
      const s = JSON.parse(fs.readFileSync(root + "/state.json")); const pr = s.prs[1];
      ${edit}
      fs.writeFileSync(root + "/state.json", JSON.stringify(s));`);
    const before = world.head();
    const { first } = world.run();
    expect(first.status).toBe("waiting");
    expect(first.detail).toContain(reason);
    expect(world.head()).toBe(before);
  });

  it("leaves a thread open when somebody adds to it during the work", () => {
    world.change((_, pr) => (pr.threads = [thread("T1", [[person("bob"), "Rename this"]])]));
    world.agent(`fs.writeFileSync("app.txt", "fixed " + run); report("fixed");
      if (run > 1) return;
      const s = JSON.parse(fs.readFileSync(root + "/state.json")); const pr = s.prs[1];
      pr.threads[0].comments.nodes.push({ id: "N", databaseId: 5, body: "And test it", author: { __typename: "User", login: "bob" } });
      fs.writeFileSync(root + "/state.json", JSON.stringify(s));`);
    expect(world.run().first.status).toBe("pushed");
    expect(world.state.prs[1].threads[0].isResolved).toBe(false);
    expect(world.run().first.status).toBe("pushed");
    expect(world.prompts()[1]).toContain("And test it");
    expect(world.state.prs[1].threads[0].isResolved).toBe(true);
  });

  it("drops a refused rerun when the job already passed", () => {
    failing();
    world.change((state) => (state.refuse = "POST actions/runs"));
    world.agent(`report("rerun", "The runner was lost.");`);
    expect(world.run().first.status).toBe("failed");
    world.change((state, pr) => {
      state.refuse = "";
      state.calls = [];
      pr.checks = [checkRun("unit", 12, "SUCCESS")];
    });
    expect(world.run().first.status).toBe("failed");
    expect(world.state.calls).not.toContain("POST actions/runs/1/rerun-failed-jobs");
    expect(world.run().first.status).toBe("watching");
    expect(world.prompts()).toHaveLength(1);
  });

  it("sends a refused rerun again without another agent round", () => {
    failing();
    world.change((state) => (state.refuse = "POST actions/runs"));
    world.agent(`report("rerun", "The runner was lost.");`);
    expect(world.run().first.status).toBe("failed");
    world.change((state) => {
      state.refuse = "";
      state.calls = [];
    });
    expect(world.run().first.status).toBe("answered");
    expect(world.state.calls).toContain("POST actions/runs/1/rerun-failed-jobs");
    world.change((_, pr) => (pr.checks = [checkRun("unit", 12, "FAILURE")]));
    world.run();
    expect(world.prompts()).toHaveLength(2);
    expect(world.prompts()[1]).toContain("It failed again after a rerun.");
  });

  it.each(["reply T1", "resolve T1"])("finishes a thread after GitHub refused to %s", (call) => {
    world.change((state, pr) => {
      state.refuse = call;
      pr.threads = [thread("T1", [[person("bob"), "Rename this"]])];
    });
    expect(world.run().first.status).toBe("pushed");
    expect(world.state.prs[1].threads[0].isResolved).toBe(false);
    // Somebody without write access cannot get in the way.
    world.change((state, pr) => {
      state.refuse = "";
      pr.threads[0].comments.nodes.push({
        id: "M",
        databaseId: 6,
        body: "x",
        author: person("mallory"),
      });
    });
    expect(world.run().first.status).toBe("answered");
    const { isResolved, comments } = world.state.prs[1].threads[0];
    expect(isResolved).toBe(true);
    const own = comments.nodes.filter(({ body }: { body: string }) =>
      body.includes("pulse-steward"),
    );
    expect(own).toHaveLength(1);
    expect(world.prompts()).toHaveLength(1);
    expect(world.run().first.status).toBe("watching");
  });

  it("gives up on a request that GitHub keeps refusing, until somebody asks", () => {
    failing();
    world.change((state) => (state.refuse = "POST actions/runs"));
    world.agent(`report("rerun", "The runner was lost.");`);
    for (let i = 0; i < 5; i++) world.run();
    expect(world.said().at(-1)).toContain("keeps refusing");
    expect(world.run().first.status).toBe("watching");
    expect(world.prompts()).toHaveLength(1);
    world.change((state) => (state.refuse = ""));
    world.say("bob", "/steward");
    expect(world.run().first.status).toBe("answered");
    expect(world.prompts()).toHaveLength(2);
  });

  it("sends nothing after a stop", () => {
    world.change((state, pr) => {
      state.refuse = "reply T1";
      pr.threads = [thread("T1", [[person("bob"), "Rename this"]])];
    });
    world.run();
    world.change((state) => (state.refuse = ""));
    world.say("bob", "/steward stop");
    expect(world.run().first.status).toBe("stopped");
    expect(world.state.prs[1].threads[0].comments.nodes).toHaveLength(1);
  });
});
