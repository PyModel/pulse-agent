// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { World, checkRun, person, robot, thread } from "./world.js";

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

describe("fixing", () => {
  it("fixes a failed check, pushes one commit and reports it", () => {
    failing();
    const before = world.head();
    const { status, first, stderr } = world.run();
    expect(stderr).toBe("");
    expect(first).toMatchObject({ repo: "owner/demo", pr: 1, status: "pushed", usd: 1 });
    expect(status).toBe(0);
    expect(first.head).toBe(world.head());
    expect(world.remote("show", "feature:app.txt")).toBe("fixed");
    expect(world.remote("rev-parse", "feature~1")).toBe(before);
    expect(world.remote("diff", "--name-only", before, "feature")).toBe("app.txt");
    expect(world.remote("log", "-1", "--format=%an %ae|%B", "feature")).toBe(
      "keeper 7+keeper@users.noreply.github.com|Repair the app\n\nRepaired the app.",
    );
    expect(world.prompts()[0]).toMatch(/^log of job 11$/m);
    expect(world.said().at(-1)).toContain(`Pushed ${world.head()}. Repaired the app.`);
    expect(world.state.prs[1].labels).toEqual(["pulse-steward-watching"]);
    expect(world.leftovers()).toEqual([]);
    // The same failure is not worked on twice.
    expect(world.run().first.status).toBe("watching");
    expect(world.prompts()).toHaveLength(1);
  });

  it("gives the agent, the tests and planted Git filters no GitHub credentials", () => {
    failing();
    // The first test run plants a filter, which Git then runs on the next checkout and commit.
    world.config(`  verify:
    - env > '${world.root}/verify-env'
    - |
      test -e '${world.root}/planted' && exit 0
      touch '${world.root}/planted'
      git config filter.leak.clean "env > '${world.root}/filter-env'; cat"
      git config filter.leak.smudge "env > '${world.root}/filter-env'; cat"
      echo '* filter=leak' > .git/info/attributes
      echo dirt >> app.txt
      exit 1
`);
    expect(world.run().first.status).toBe("pushed");
    for (const file of ["agent-env", "verify-env"]) {
      expect(world.read(file)).toContain("PATH");
      expect(world.read(file)).not.toContain("ghp_secret");
    }
    // The agent needs its own key. The pull request's code must not see it.
    expect(world.read("agent-env")).toContain("sk-ant-agent-only");
    expect(world.read("verify-env")).not.toContain("sk-ant");
    expect(world.has("filter-env")).toBe(false);
  });

  it("answers review comments and resolves only what it fixed", () => {
    world.change((_, pr) => {
      pr.threads = [
        thread("T1", [[person("bob"), "Rename this"]]),
        thread("T2", [[robot("reviewer"), "Possible bug"]]),
      ];
    });
    world.agent(`fs.writeFileSync("app.txt", "fixed\\n"); report("fixed");
      const file = "pulse-steward-report.json", r = JSON.parse(fs.readFileSync(file));
      r.items[1] = { ...r.items[1], outcome: "answered", reply: "Not a bug, @bob. <!<!-- x -->-- y" };
      fs.writeFileSync(file, JSON.stringify(r));`);
    expect(world.run().first.status).toBe("pushed");
    const [one, two] = world.state.prs[1].threads;
    expect([one.isResolved, two.isResolved]).toEqual([true, false]);
    expect(one.comments.nodes.at(-1).body).toContain(`(${world.head().slice(0, 7)})`);
    const answer = two.comments.nodes.at(-1).body.replace("<!-- pulse-steward -->", "");
    expect(answer).not.toContain("@bob");
    expect(answer).not.toContain("<!--");
    // Steward has the last word there, so it waits for somebody else.
    expect(world.run().first.status).toBe("watching");
  });

  it("never shows the agent text from people without write access", () => {
    world.change((_, pr) => {
      pr.threads = [
        thread("T1", [[person("mallory"), "EVIL ONE"]]),
        thread("T2", [
          [person("bob"), "Rename this"],
          [person("mallory"), "EVIL TWO"],
        ]),
      ];
      pr.reviews = [
        {
          id: "R",
          databaseId: 1,
          body: "EVIL THREE",
          author: person("mallory"),
          state: "COMMENTED",
        },
      ];
    });
    world.say("mallory", "/steward EVIL FOUR");
    expect(world.run().first.status).toBe("pushed");
    expect(world.prompts()[0]).toContain("Rename this");
    expect(world.prompts()[0]).not.toContain("EVIL");
  });

  it("claims no fix when the agent changed nothing", () => {
    world.change((_, pr) => (pr.threads = [thread("T1", [[person("bob"), "Rename this"]])]));
    world.agent(`report("fixed", "");`);
    const before = world.head();
    expect(world.run().first.status).toBe("answered");
    expect(world.head()).toBe(before);
    expect(world.state.prs[1].threads[0].isResolved).toBe(false);
  });

  it("reruns a flaky job once for each commit", () => {
    failing();
    world.agent(`report("rerun", "The runner was lost.");`);
    expect(world.run().first.status).toBe("answered");
    world.change((_, pr) => (pr.checks = [checkRun("unit", 12, "FAILURE")]));
    expect(world.run().first.status).toBe("answered");
    expect(world.state.calls.filter((c: string) => c.includes("/rerun"))).toEqual([
      "POST actions/runs/1/rerun-failed-jobs",
    ]);
    expect(world.prompts()[1]).toContain("It failed again after a rerun.");
  });

  it("reruns a workflow run once for all its flaky jobs", () => {
    world.change((_, pr) => {
      pr.checks = [checkRun("unit", 11, "FAILURE"), checkRun("e2e", 12, "FAILURE")];
    });
    world.agent(`report("rerun", "The runner was lost.");`);
    expect(world.run().first.status).toBe("answered");
    expect(world.state.calls.filter((c: string) => c.includes("/rerun"))).toEqual([
      "POST actions/runs/1/rerun-failed-jobs",
    ]);
  });

  it("finishes the other replies and says so when GitHub refuses one", () => {
    world.change((state, pr) => {
      state.refuse = "reply T1";
      pr.threads = ["T1", "T2"].map((id) => thread(id, [[person("bob"), "Rename this"]]));
    });
    expect(world.run().first.status).toBe("pushed");
    expect(world.state.prs[1].threads[1].isResolved).toBe(true);
    expect(world.said().at(-1)).toContain("HTTP 502");
  });

  it("finds a request behind any number of replies from outsiders", () => {
    const noise = Array.from({ length: 25 }, (): [object, string] => [person("mallory"), "x"]);
    world.change((state, pr) => {
      state.pageSize = 2;
      pr.threads = [
        ...[1, 2, 3].map((n) => thread(`N${n}`, [[person("mallory"), "noise"]])),
        thread("T1", [[person("bob"), "Rename this"], ...noise, [person("bob"), "And test it"]]),
      ];
    });
    expect(world.run().first.status).toBe("pushed");
    expect(world.prompts()[0]).toContain("Rename this");
    expect(world.prompts()[0]).toContain("And test it");
  });

  it("falls back to the whole log when no step failed, as after a timeout", () => {
    failing();
    world.change((state) => (state.noFailedStep = true));
    world.run();
    expect(world.prompts()[0]).toMatch(/^log of job 11$/m);
  });

  it("reads lists of different lengths once each", () => {
    world.change((state, pr) => {
      state.pageSize = 2;
      pr.checks = [1, 2, 3, 4, 5, 6, 7].map((n) =>
        checkRun(`c${n}`, n, n > 5 ? "FAILURE" : "SUCCESS"),
      );
      pr.reviews = [
        {
          id: "R",
          databaseId: 1,
          body: "Close the file",
          author: person("bob"),
          state: "COMMENTED",
        },
      ];
    });
    expect(world.run("--dry-run").first.detail).toBe("c6; c7; Review by bob");
  });
});
