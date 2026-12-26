// SPDX-License-Identifier: MIT
// The release job thanks people through the real script against a local stand-in for GitHub.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseCIConfig } from "../src/core/ci-parser.js";

const user = (login: string, type = "User") => ({ __typename: type, login });
const commit = (authors: string[], pulls: object[] = []) => ({
  authors: { nodes: authors.map((login) => ({ user: { login } })) },
  associatedPullRequests: { nodes: pulls },
});
const pull = (author: object, reviewers: object[], reporters: object[], merged = true) => ({
  merged,
  author,
  reviews: { nodes: reviewers.map((reviewer) => ({ author: reviewer })) },
  closingIssuesReferences: { nodes: reporters.map((reporter) => ({ author: reporter })) },
});

describe("release workflow", () => {
  const source = readFileSync(".github/workflows/release.yml", "utf8");
  const { jobs, permissions } = parse(source);

  it("never offers a release job for a local run", () => {
    const parsed = parseCIConfig(process.cwd(), "github").filter(
      (job) => job.sourceFile === "release.yml",
    );
    expect(parsed).toHaveLength(Object.keys(jobs).length);
    expect(parsed.filter((job) => job.skipReason === null)).toEqual([]);
  });

  it("pins every action and gives each job only the access it needs", () => {
    const actions = [...source.matchAll(/uses: (\S+)/g)].map(([, action]) => action);
    expect(actions.length).toBeGreaterThan(0);
    for (const action of actions) expect(action).toMatch(/@[0-9a-f]{40}$/);
    expect(permissions).toEqual({});
    expect(jobs.package.permissions).toEqual({ contents: "read" });
    expect(jobs.github.permissions).toEqual({ contents: "write" });
    expect(jobs.npm.permissions).toEqual({ "id-token": "write" });
    expect(jobs.npm.environment).toBe("npm");
  });

  it("publishes only what the package job verified", () => {
    expect(jobs.package.if).toBe("needs.release-please.outputs.release_created == 'true'");
    expect(jobs.package.steps.map((step: { run?: string }) => step.run)).toContain(
      "npm run verify",
    );
    expect(jobs.github.needs).toContain("package");
    expect(jobs.npm.needs).toEqual(expect.arrayContaining(["package", "github"]));
  });

  it("starts at 0.1.0 and always raises the minor version", () => {
    const config = JSON.parse(readFileSync("release-please-config.json", "utf8"));
    expect(config).toMatchObject({
      "initial-version": "0.1.0",
      versioning: "always-bump-minor",
      draft: true,
      "force-tag-creation": true,
    });
  });
});

describe("release contributor credits", () => {
  let server: Server;
  afterEach(() => new Promise((done) => server.close(done)));

  async function thank(notes: string, pages: object[][], generated = "", runs = 1) {
    const release = { tag_name: "v0.2.0", body: notes };
    const queries: Array<Record<string, unknown>> = [];
    server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      let reply: object = release;
      // GitHub drops the tag of a draft when an update does not repeat it.
      if (req.method === "PATCH") Object.assign(release, { tag_name: "untagged-1" }, body);
      else if (req.url?.endsWith("/generate-notes")) reply = { body: generated };
      else if (req.url === "/graphql") {
        queries.push(body.variables);
        const index = Number(body.variables.cursor ?? 0);
        const connection = {
          pageInfo: { hasNextPage: index + 1 < pages.length, endCursor: String(index + 1) },
          nodes: pages[index],
        };
        const repository = body.variables.base
          ? { ref: { compare: { commits: connection } } }
          : { object: { history: connection } };
        reply = { data: { repository } };
      }
      res.end(JSON.stringify(reply));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    for (let i = 0; i < runs; i++) {
      await promisify(execFile)(process.execPath, ["scripts/thank-contributors.mjs", "7"], {
        env: {
          PATH: process.env.PATH,
          GH_TOKEN: "test",
          GITHUB_REPOSITORY: "owner/repo",
          GITHUB_API_URL: `http://127.0.0.1:${port}`,
        },
      });
    }
    return { body: release.body, tag: release.tag_name, queries };
  }

  it("thanks authors, reviewers and reporters once, without bots or self-reviews", async () => {
    const notes = "## [0.2.0](https://github.com/owner/repo/compare/v0.1.0...v0.2.0)\n\n* a fix";
    const pages = [
      [commit(["zoe", "claude", "dependabot[bot]"], [pull(user("zoe"), [user("zoe")], [])])],
      [
        commit(
          ["Ada", "ada"],
          [
            pull(user("Ada"), [user("rev"), user("coderabbitai", "Bot")], [user("ira")]),
            pull(user("stranger"), [], [], false),
          ],
        ),
      ],
    ];
    const generated = [
      "* @zoe made their first contribution in https://github.com/owner/repo/pull/2",
      "* @dependabot[bot] made their first contribution in https://github.com/owner/repo/pull/3",
    ].join("\n");
    const { body, tag, queries } = await thank(notes, pages, generated, 2);
    expect(queries[0]).toMatchObject({ base: "refs/tags/v0.1.0", head: "v0.2.0" });
    expect(tag).toBe("v0.2.0");
    expect(body).toBe(`${notes}

<!-- pulse-contributors:start -->

### New contributors

* @zoe made their first contribution in https://github.com/owner/repo/pull/2

### Contributors

Thanks to @Ada, @ira, @rev, and @zoe for contributing to this release!

* Reviews: @rev
* Issue reports: @ira

<!-- pulse-contributors:end -->
`);
  });

  it("reads the whole history for the first release and adds nothing for bots alone", async () => {
    const { body, queries } = await thank("## 0.1.0", [[commit(["renovate[bot]"])]]);
    expect(queries[0]).not.toHaveProperty("base");
    expect(body).toBe("## 0.1.0\n");
  });
});
