// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { World, checkRun, person, robot } from "./world.js";

const FIX = `fs.writeFileSync("app.txt", "fixed\\n"); report("fixed");`;
let world: World;
beforeEach(() => {
  world = new World();
  world.agent(FIX);
});
afterEach(() => world.close());

const failing = () => world.change((_, pr) => (pr.checks = [checkRun("unit", 11, "FAILURE")]));

describe("starting and stopping", () => {
  it.each([
    ["a fork", (pr: any) => (pr.isCrossRepository = true)],
    ["the default branch", (pr: any) => (pr.headRefName = "main")],
    ["the description", (pr: any) => (pr.body = "x <!-- pulse-steward-disable -->")],
    ["an author without write access", (pr: any) => (pr.author = person("mallory"))],
    ["an unlisted bot", (pr: any) => (pr.author = robot("renovate"))],
  ])("refuses because of %s, even when asked", (_, edit) => {
    failing();
    world.change((_state, pr) => edit(pr));
    expect(world.run().first.status).toBe("skipped");
    expect(world.state.calls).toEqual([]);
    world.say("bob", "/steward");
    expect(world.run().first.status).toBe("stopped");
    expect(world.prompts()).toEqual([]);
    // It answers once.
    expect(world.run().first.status).toBe("skipped");
  });

  it("waits for a request by default, and only from someone with write access", () => {
    failing();
    world.change((state) => (state.files = {}));
    expect(world.run().first.status).toBe("skipped");
    world.say("mallory", "/steward");
    world.change((_, pr) => {
      pr.labels = ["pulse-steward-watching"];
      pr.labelledBy = { "pulse-steward-watching": person("mallory") };
    });
    expect(world.run().first.status).toBe("skipped");
    world.change(
      (state) => (state.files[".pulse.yml"] = 'steward: { verify: ["grep -qx fixed app.txt"] }\n'),
    );
    world.change((_, pr) => (pr.labelledBy = { "pulse-steward-watching": person("bob") }));
    expect(world.run().first.status).toBe("pushed");
  });

  it("does nothing at all when it is off", () => {
    failing();
    world.change((state) => (state.files[".pulse.yml"] = "steward: { start: off }\n"));
    world.say("bob", "/steward");
    expect(world.run().first.status).toBe("skipped");
    expect(world.state.calls).toEqual([]);
  });

  it("stays stopped until a person starts it again", () => {
    expect(world.run().first.status).toBe("watching");
    world.say("bob", "/steward stop");
    expect(world.run().first).toMatchObject({ status: "stopped", detail: "Stopped by bob." });
    expect(world.state.prs[1].labels).toEqual([]);
    failing();
    expect(world.run().first.status).toBe("skipped");
    world.say("bob", "/steward");
    expect(world.run().first.status).toBe("pushed");
    world.change((_, pr) => (pr.labels = []));
    expect(world.run().first).toMatchObject({ detail: "Someone removed the label." });
  });

  it("follows a request in a comment", () => {
    world.say("bob", "/steward Please rename the app");
    expect(world.run().first.status).toBe("pushed");
    expect(world.prompts()[0]).toContain("Please rename the app");
    expect(world.run().first.status).toBe("watching");
  });

  it("skips drafts unless the repository includes them", () => {
    failing();
    world.change((_, pr) => (pr.isDraft = true));
    expect(world.run().first.status).toBe("skipped");
    world.change(
      (state) =>
        (state.files[".pulse.yml"] =
          'steward: { start: on-with-drafts, verify: ["grep -qx fixed app.txt"] }\n'),
    );
    expect(world.run().first.status).toBe("pushed");
  });

  it("helps a listed bot only after a failure and without auto-merge", () => {
    world.config("");
    world.change((state) => {
      state.files[".claude/skills/steward/SKILL.md"] =
        '---\nname: steward\nsteward:\n  bot_authors: ["bot:renovate"]\n---\nUse tabs.\n';
      state.prs[1].author = robot("renovate");
      state.prs[1].autoMergeRequest = { enabledAt: null };
    });
    expect(world.run().first.status).toBe("skipped");
    failing();
    expect(world.run().first.status).toBe("skipped");
    world.config('  allow_auto_merge: true\n  verify: ["grep -qx fixed app.txt"]\n');
    expect(world.run().first.status).toBe("pushed");
    expect(world.prompts()[0]).toContain("Use tabs.");
  });

  it("mutes progress comments", () => {
    failing();
    world.say("bob", "/steward mute");
    expect(world.run().first.status).toBe("pushed");
    expect(world.said()).toEqual([]);
    expect(world.state.prs[1].labels).toContain("pulse-steward-muted");
  });

  it("obeys a stop with an explanation, in any case", () => {
    failing();
    expect(world.run().first.status).toBe("pushed");
    world.change((_, pr) => (pr.checks = [checkRun("unit", 12, "FAILURE")]));
    world.say("bob", "/Steward Stop, I will finish this myself");
    expect(world.run().first.status).toBe("stopped");
    expect(world.prompts()).toHaveLength(1);
  });

  it("stays stopped when GitHub fails halfway through the stop", () => {
    world.run();
    world.say("bob", "/steward stop");
    world.change((state) => (state.refuse = "DELETE"));
    expect(world.run().first.status).toBe("failed");
    failing();
    world.change((state) => (state.refuse = ""));
    expect(world.run().first.status).toBe("stopped");
    expect(world.run().first.status).toBe("skipped");
    expect(world.prompts()).toEqual([]);
  });

  it("refuses a settings block that is not a list of settings", () => {
    failing();
    world.change((state) => {
      state.files[".claude/skills/steward/SKILL.md"] = "---\nsteward: { start: on }\n---\n";
      state.files[".pulse.yml"] = "steward: false\n";
    });
    const { status, stderr } = world.run();
    expect(status).not.toBe(0);
    expect(stderr).toContain("steward");
    expect(world.state.calls).toEqual([]);
  });

  it("reads a bot's review only when it asks for changes", () => {
    const review = (id: string, state: string, body: string) => ({
      id,
      databaseId: 1,
      body,
      state,
      author: robot("reviewer"),
    });
    world.change((_, pr) => {
      pr.reviews = [
        review("R1", "COMMENTED", "Walkthrough"),
        review("R2", "CHANGES_REQUESTED", "Close the file"),
      ];
    });
    expect(world.run().first.status).toBe("pushed");
    expect(world.prompts()[0]).toContain("Close the file");
    expect(world.prompts()[0]).not.toContain("Walkthrough");
  });
});
