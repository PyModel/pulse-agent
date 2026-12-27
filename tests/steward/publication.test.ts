// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { World, person, thread } from "./world.js";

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
