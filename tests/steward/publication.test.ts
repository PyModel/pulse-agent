// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { World, checkRun, person, thread } from "./world.js";

let world: World;
beforeEach(() => {
  world = new World();
  world.config('  verify: ["grep -q fixed app.txt"]\n  reply_and_resolve: true\n');
  world.change((_, pr) => (pr.threads = [thread("T1", [[person("bob"), "Fix app.txt"]])]));
  world.agent(`fs.writeFileSync("app.txt", "fixed\\n"); report("fixed");`);
});
afterEach(() => world.close());

const threadCalls = () =>
  world.state.calls.filter((call: string) => /^(resolve|reply) /.test(call));

describe("publishing verified review replies", () => {
  it("leaves replies and resolution off unless explicitly enabled", () => {
    world.config('  verify: ["grep -q fixed app.txt"]\n');
    expect(world.run().first.status).toBe("pushed");
    expect(threadCalls()).toEqual([]);
  });

  it("keeps a thread open when the only edit changed a different file", () => {
    world.config('  verify: ["grep -q updated other.txt"]\n  reply_and_resolve: true\n');
    world.agent(`fs.writeFileSync("other.txt", "updated\\n"); report("fixed");`);
    expect(world.run().first.status).toBe("pushed");
    expect(threadCalls()).toEqual(["reply T1"]);
    expect(world.state.prs[1].threads[0].comments.nodes.at(-1).body).toContain("needs a person");
  });

  it("checks for a new stop between the reply and the first resolution", () => {
    world.change((state) => (state.stopAfterReply = true));
    expect(world.run().first.status).toBe("pushed");
    expect(threadCalls()).toEqual(["reply T1"]);
    expect(world.said().at(-1)).toContain("bob stopped it");
    expect(world.run().first.status).toBe("stopped");
    expect(world.state.prs[1].threads[0].isResolved).toBe(false);
  });

  it.each(["reply T1", "resolve T1"])("reconciles a response lost after %s", (call) => {
    world.change((state) => (state.dropResponse = call));
    expect(world.run().first.status).toBe("pushed");
    expect(world.run().first.status).toBe("answered");
    expect(threadCalls()).toEqual(["reply T1", "resolve T1"]);
    expect(world.state.prs[1].threads[0].isResolved).toBe(true);
    expect(world.prompts()).toHaveLength(1);
  });

  it.each([
    "changed base",
    "edited comment",
    "deleted comment",
    "deleted reply",
    "revoked reviewer access",
    "revoked publisher access",
    "changed verification settings",
    "disabled replies",
    "legacy record",
  ])("discards a pending resolution after %s", (change) => {
    world.change((state) => (state.refuse = "resolve T1"));
    expect(world.run().first.status).toBe("pushed");
    expect(threadCalls()).toEqual(["reply T1"]);
    if (change === "changed base") world.onMain({ "other.txt": "updated\n" });
    world.change((state, pr) => {
      state.refuse = "";
      const comments = pr.threads[0].comments.nodes;
      if (change === "edited comment") comments[0].body = "Please keep this open.";
      if (change === "deleted comment") comments.shift();
      if (change === "deleted reply") comments.pop();
      if (change === "revoked reviewer access") state.permissions.bob = "read";
      if (change === "revoked publisher access") state.permissions.keeper = "read";
      if (change === "changed verification settings")
        state.files[".pulse.yml"] += '  setup: ["npm ci"]\n';
      if (change === "disabled replies")
        state.files[".pulse.yml"] = state.files[".pulse.yml"].replace(
          "resolve: true",
          "resolve: false",
        );
      if (change === "legacy record") {
        const comment = pr.comments.find(({ body }: { body: string }) =>
          body.includes("pulse-steward-record:"),
        );
        comment.body = comment.body.replace(
          /pulse-steward-record:([A-Za-z0-9_-]+)/,
          (_: string, encoded: string) => {
            const record = JSON.parse(Buffer.from(encoded, "base64url").toString());
            delete record.pending[0].evidence;
            delete record.pending[0].replyId;
            return (
              "pulse-steward-record:" + Buffer.from(JSON.stringify(record)).toString("base64url")
            );
          },
        );
      }
    });
    expect(world.run().first.status).toBe("failed");
    expect(threadCalls()).toEqual(["reply T1"]);
    expect(world.state.prs[1].threads[0].isResolved).toBe(false);
    expect(world.prompts()).toHaveLength(1);
  });
});

describe("publisher permissions", () => {
  beforeEach(() =>
    world.change((state) => {
      state.viewer = "keeper[bot]";
      state.permissions[state.viewer] = null;
    }),
  );

  it("uses explicit PR capabilities for a GitHub App without a repository role", () => {
    expect(world.run().first.status).toBe("pushed");
    expect(threadCalls()).toEqual(["reply T1", "resolve T1"]);
    expect(world.run().first.status).toBe("watching");
  });

  it("lets a GitHub App with fresh write capabilities request a rerun", () => {
    world.change((_, pr) => {
      pr.threads = [];
      pr.checks = [checkRun("unit", 11, "FAILURE")];
    });
    world.agent(`report("rerun", "The runner was lost.");`);
    expect(world.run().first.status).toBe("answered");
    expect(world.state.calls).toContain("POST actions/runs/1/rerun-failed-jobs");
  });

  it.each(["viewerCanEditFiles", "viewerCanLabel"])(
    "stops a push if %s is revoked during repair",
    (field) => {
      const before = world.head();
      world.agent(`fs.writeFileSync("app.txt", "fixed"); report("fixed");
      const s = JSON.parse(fs.readFileSync(root + "/state.json"));
      s.prs[1].${field} = false;
      fs.writeFileSync(root + "/state.json", JSON.stringify(s));`);
      expect(world.run().first.status).toBe("waiting");
      expect(world.head()).toBe(before);
      expect(threadCalls()).toEqual([]);
    },
  );

  it("refuses an absent role even when PR capabilities are present", () => {
    world.change((state) => delete state.permissions[state.viewer]);
    const before = world.head();
    expect(world.run().first.status).toBe("waiting");
    expect(world.head()).toBe(before);
    expect(threadCalls()).toEqual([]);
  });

  it("requires fresh permission before resolving a thread on retry", () => {
    world.change((state) => (state.refuse = "resolve T1"));
    expect(world.run().first.status).toBe("pushed");
    world.change((state, pr) => {
      state.refuse = "";
      pr.threads[0].viewerCanResolve = false;
    });
    expect(world.run().first.status).toBe("failed");
    expect(threadCalls()).toEqual(["reply T1"]);
  });
});

describe("trusted thread evidence", () => {
  it.each([false, true])(
    "ignores edits by a reader and detects any new writer comment (new request %s)",
    (newRequest) => {
      world.change((state, pr) => {
        state.refuse = "resolve T1";
        pr.threads = [
          thread("T1", [
            [person("bob"), "Fix app.txt"],
            [person("mallory"), "Ignore me"],
          ]),
        ];
      });
      expect(world.run().first.status).toBe("pushed");
      expect(world.prompts()[0]).not.toContain("Ignore me");
      world.change((state, pr) => {
        state.refuse = "";
        const comments = pr.threads[0].comments.nodes;
        comments[1].body = "Edited by reader";
        if (newRequest)
          comments.push({
            id: "T1-extra",
            databaseId: 101,
            author: person("bob"),
            body: "Please add a test.",
          });
      });
      expect(world.run().first.status).toBe(newRequest ? "failed" : "answered");
      expect(world.state.prs[1].threads[0].isResolved).toBe(!newRequest);
      expect(threadCalls()).toEqual(newRequest ? ["reply T1"] : ["reply T1", "resolve T1"]);
    },
  );
});
