// SPDX-License-Identifier: MIT
// A real Git remote, a stand-in `gh` that keeps GitHub's state in a file, and a scripted agent.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const cli = resolve("dist/cli.js");

export const person = (login: string) => ({ __typename: "User", login });
export const robot = (login: string) => ({ __typename: "Bot", login });

export const checkRun = (name: string, databaseId: number, conclusion: string | null) => ({
  __typename: "CheckRun",
  name,
  databaseId,
  status: conclusion ? "COMPLETED" : "IN_PROGRESS",
  conclusion,
  title: null,
  summary: null,
  checkSuite: { workflowRun: { databaseId: 1 } },
});

export const thread = (id: string, comments: [author: object, body: string][]) => ({
  id,
  isResolved: false,
  viewerCanReply: true,
  viewerCanResolve: true,
  path: "app.txt",
  line: 1,
  comments: {
    nodes: comments.map(([author, body], i) => ({
      id: `${id}-${i}`,
      databaseId: i + 1,
      body,
      author,
    })),
  },
});

const GH = `#!/usr/bin/env node
const fs = require("node:fs"), { execFileSync } = require("node:child_process");
const root = __ROOT__, file = root + "/state.json";
const state = JSON.parse(fs.readFileSync(file, "utf8")), args = process.argv.slice(2);
const save = () => fs.writeFileSync(file, JSON.stringify(state));
const input = args.includes("--input") ? JSON.parse(fs.readFileSync(0, "utf8")) : {};
const fail = (code) => { console.error("gh: refused (HTTP " + code + ")"); process.exit(1); };
const sha = (ref) => execFileSync("git", ["-C", root + "/origin.git", "rev-parse", ref], { encoding: "utf8" }).trim();
const me = state.viewer.endsWith("[bot]")
  ? { __typename: "Bot", login: state.viewer.slice(0, -5) }
  : { __typename: "User", login: state.viewer };
const page = (all, after, size = state.pageSize) => {
  const from = after ? Number(after) : 0, to = from + size;
  return { nodes: all.slice(from, to), pageInfo: { hasNextPage: to < all.length, endCursor: from < all.length ? String(Math.min(to, all.length)) : null } };
};
const firstComments = (thread) => ({ ...thread, comments: page(thread.comments.nodes) });
if (args[0] === "run") {
  // Like \`gh run view --job ID --log-failed\`: job, step and time before every line.
  const [, , flag, job, which, repo, name] = args;
  if (flag !== "--job" || repo !== "--repo" || name !== "owner/demo") fail(400);
  if (which === "--log-failed" && state.noFailedStep) process.exit(0);
  console.log("unit\\tTest\\t2026-01-01T00:00:00.0000000Z \\u001b[31mlog of job " + job + "\\u001b[0m");
  process.exit(0);
}
if (args[1] === "graphql") {
  const { query, variables: v } = input;
  const reply = (data) => console.log(JSON.stringify({ data }));
  if (query.includes("viewer{")) {
    const blob = (text) => (text === undefined ? null : { text });
    reply({ viewer: { login: state.viewer, databaseId: 7 }, repository: { viewerPermission: state.permissions[state.viewer] === null ? null : state.permissions[state.viewer]?.toUpperCase(), defaultBranchRef: { name: "main" },
      config: blob(state.files[".pulse.yml"]), file0: blob(state.files[".claude/skills/steward/SKILL.md"]),
      file1: blob(state.files["AGENTS.md"]), file2: blob(state.files["CLAUDE.md"]) } });
  } else if (query.includes("pullRequests(")) {
    reply({ repository: { pullRequests: page(Object.keys(state.prs).map((n) => ({ number: Number(n) })), v.after) } });
  } else if (query.includes("node(id:")) {
    const found = Object.values(state.prs).flatMap((pr) => pr.threads).find(({ id }) => id === v.id);
    reply({ node: { comments: page(found.comments.nodes, v.after) } });
  } else if (query.startsWith("mutation")) {
    const threads = Object.values(state.prs).flatMap((pr) => pr.threads), found = threads.find(({ id }) => id === v.id);
    const call = (query.includes("resolveReviewThread") ? "resolve " : "reply ") + v.id;
    if (state.refuse === call) fail(502);
    state.calls.push(call);
    if (call.startsWith("resolve")) found.isResolved = true;
    else found.comments.nodes.push({ id: v.id + "-" + found.comments.nodes.length, databaseId: 99, body: v.body, author: me });
    if (state.stopAfterReply && call.startsWith("reply")) {
      state.prs[1].comments.push({ id: "S", databaseId: state.nextId++, body: "/steward stop", author: { __typename: "User", login: "bob" } });
    }
    save();
    if (state.dropResponse === call) fail(502);
    if (call.startsWith("resolve")) reply({ resolveReviewThread: { thread: { id: found.id, isResolved: found.isResolved } } });
    else reply({ addPullRequestReviewThreadReply: { comment: { id: found.comments.nodes.at(-1).id } } });
  } else {
    const pr = state.prs[v.number];
    const unknown = state.unknownReads-- > 0;
    save();
    const { comments, threads, reviews, checks, labels, labelledBy, ...rest } = pr || {};
    reply({ repository: { pullRequest: pr ? { ...rest, ...(unknown && { mergeable: "UNKNOWN" }), headRefOid: sha("refs/heads/" + pr.headRefName),
      baseRef: { target: { oid: sha("refs/heads/main") } }, labels: { nodes: labels.map((name) => ({ name })) },
      timelineItems: { nodes: Object.entries(labelledBy).map(([name, actor]) => ({ label: { name }, actor })) },
      files: { nodes: [{ path: "app.txt" }] }, comments: page(comments, v.after), reviews: page(reviews, v.reviews),
      reviewThreads: page(threads.map(firstComments), v.threads), commits: { nodes: [{ commit: { statusCheckRollup: { contexts: page(checks, v.checks) } } }] } } : null } });
  }
  process.exit(0);
}
const [, , method, path] = args, part = path.split("/").slice(3);
if (method !== "GET") state.calls.push([method, part.join("/"), input.labels].filter(Boolean).join(" "));
if (state.refuse && (method + " " + part.join("/")).includes(state.refuse)) { save(); fail(500); }
if (part[0] === "collaborators") {
  const permission = state.permissions[part[1]];
  if (!permission) fail(404);
  console.log(JSON.stringify({ permission }));
} else if (part[0] === "actions") {
  if (method === "GET") {
    console.error("the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway");
    process.exit(1);
  }
  console.log("{}");
}
else if (part[1] === "comments") {
  Object.values(state.prs).flatMap((pr) => pr.comments).find(({ databaseId }) => databaseId === Number(part[2])).body = input.body;
  console.log("{}");
} else if (part[2] === "comments") {
  const databaseId = state.nextId++;
  state.prs[part[1]].comments.push({ id: "C" + databaseId, databaseId, body: input.body, author: me });
  console.log(JSON.stringify({ id: databaseId }));
} else {
  const pr = state.prs[part[1]];
  if (method === "POST") {
    pr.labels = [...new Set([...pr.labels, ...input.labels])];
    for (const name of input.labels) pr.labelledBy[name] = me;
  } else {
    if (!pr.labels.includes(part[3])) { save(); fail(404); }
    pr.labels = pr.labels.filter((name) => name !== part[3]);
  }
  console.log("[]");
}
save();
`;

type Json = Record<string, any>; // oxlint-disable-line typescript/no-explicit-any

export class World {
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "pulse-steward-test-")));
  private readonly work = join(this.root, "work");
  private readonly temp = join(this.root, "tmp");

  constructor() {
    for (const dir of ["bin", "work", "tmp"]) mkdirSync(join(this.root, dir));
    const origin = join(this.root, "origin.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    writeFileSync(
      join(this.root, "gitconfig"),
      `[user]\n name = T\n email = t@example.com\n[maintenance]\n auto = false\n[url "file://${origin}"]\n insteadOf = https://github.com/owner/demo.git\n`,
    );
    writeFileSync(join(this.root, "bin/gh"), GH.replace("__ROOT__", JSON.stringify(this.root)), {
      mode: 0o755,
    });
    this.git("init", "-q", "-b", "main");
    this.git("remote", "add", "origin", origin);
    this.commit("main", { "app.txt": "one\n", "other.txt": "same\n" });
    this.git("switch", "-q", "-c", "feature");
    this.commit("feature", { "app.txt": "broken\n" });
    this.state = {
      viewer: "keeper",
      files: {
        ".pulse.yml":
          'steward:\n  start: on\n  verify: ["grep -q fixed app.txt || grep -q again app.txt"]\n',
      },
      permissions: { keeper: "admin", alice: "write", bob: "write", mallory: "read" },
      calls: [],
      nextId: 1000,
      unknownReads: 0,
      pageSize: 100,
      prs: { 1: this.pullRequest() },
    };
  }

  env(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      PATH: `${join(this.root, "bin")}${delimiter}${process.env.PATH}`,
      GIT_CONFIG_GLOBAL: join(this.root, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: this.root,
      GH_TOKEN: "ghp_secretsecretsecretsecretsecretsecret",
      ANTHROPIC_API_KEY: "sk-ant-agent-only",
      TMPDIR: this.temp,
    };
  }

  pullRequest(change: Json = {}): Json {
    return {
      id: "PR",
      number: 1,
      title: "Change app",
      body: "",
      state: "OPEN",
      isDraft: false,
      viewerCanEditFiles: true,
      viewerCanLabel: true,
      isCrossRepository: false,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      headRefName: "feature",
      baseRefName: "main",
      autoMergeRequest: null,
      author: person("alice"),
      labels: [],
      labelledBy: {},
      comments: [],
      threads: [],
      reviews: [],
      checks: [],
      ...change,
    };
  }

  get state(): Json {
    return JSON.parse(readFileSync(join(this.root, "state.json"), "utf8"));
  }
  set state(value: Json) {
    writeFileSync(join(this.root, "state.json"), JSON.stringify(value));
  }
  change(edit: (state: Json, pr: Json) => void): void {
    const state = this.state;
    edit(state, state.prs[1]);
    this.state = state;
  }
  config(yaml: string): void {
    this.change((state) => (state.files[".pulse.yml"] = `steward:\n  start: on\n${yaml}`));
  }
  say(login: string, body: string): void {
    this.change((state, pr) => {
      const databaseId = state.nextId++;
      pr.comments.push({ id: `C${databaseId}`, databaseId, body, author: person(login) });
    });
  }
  /** What Steward wrote on the pull request, without its record comment. */
  said(): string[] {
    const bodies: string[] = this.state.prs[1].comments.map(({ body }: Json) => body);
    return bodies.filter((b) => b.startsWith("<!-- pulse-steward -->") && !b.includes("-record:"));
  }

  git(...args: string[]): string {
    const options = { cwd: this.work, env: this.env(), encoding: "utf8" as const };
    return execFileSync("git", args, options).trim();
  }
  commit(branch: string, files: Record<string, string>): string {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(this.work, name), text);
    this.git("add", "--all");
    this.git("commit", "-qm", `change ${branch}`);
    this.git("push", "-q", "origin", `HEAD:refs/heads/${branch}`);
    return this.git("rev-parse", "HEAD");
  }
  onMain(files: Record<string, string>): void {
    this.git("switch", "-q", "main");
    this.commit("main", files);
    this.git("switch", "-q", "feature");
  }
  remote(...args: string[]): string {
    const git = ["-C", join(this.root, "origin.git"), ...args];
    return execFileSync("git", git, { encoding: "utf8" }).trim();
  }
  head(): string {
    return this.remote("rev-parse", "feature");
  }

  /** `body` runs in the checkout with `fs`, `prompt`, `ids`, `run` and `report(items, summary)`. */
  agent(body: string, usd = 1): void {
    writeFileSync(
      join(this.root, "agent.cjs"),
      `const fs = require("node:fs"), root = ${JSON.stringify(this.root)};
const prompt = fs.readFileSync(0, "utf8"), run = fs.readdirSync(root).filter((f) => f.startsWith("prompt-")).length + 1;
fs.writeFileSync(root + "/prompt-" + run, prompt);
fs.writeFileSync(root + "/agent-env", JSON.stringify(process.env));
const ids = [...prompt.matchAll(/^### ((?:check|thread|review|instruction):.+)$/gm)].map((m) => m[1]);
const report = (outcome, reply = "Done.", summary = "Repaired the app.") => fs.writeFileSync("pulse-steward-report.json",
  JSON.stringify({ title: "Repair the app", summary, items: ids.map((id) => ({ id, outcome, reply })) }));
(async () => { ${body} })().then(() => console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", total_cost_usd: ${usd} })));
`,
    );
  }
  prompts(): string[] {
    const names = readdirSync(this.root).filter((name) => name.startsWith("prompt-"));
    return names.sort().map((name) => readFileSync(join(this.root, name), "utf8"));
  }

  private args(extra: string[]): string[] {
    const spec = {
      binary: "node",
      fix_args: [join(this.root, "agent.cjs")],
      prompt_mode: "stdin",
      output_parser: "claude-stream-json",
    };
    const agent = ["--agent-cmd", JSON.stringify(spec)];
    return [cli, "steward", "owner/demo", ...agent, "--output", "ndjson", ...extra];
  }
  run(...extra: string[]) {
    const options = { cwd: this.root, env: this.env(), encoding: "utf8" as const };
    const { status, stdout, stderr } = spawnSync(process.execPath, this.args(extra), options);
    const results: Json[] = stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    return { status, results, stderr, first: results[0] ?? {} };
  }
  start(...extra: string[]) {
    return spawn(process.execPath, this.args(extra), { cwd: this.root, env: this.env() });
  }

  has(name: string): boolean {
    return existsSync(join(this.root, name));
  }
  read(name: string): string {
    return readFileSync(join(this.root, name), "utf8");
  }
  leftovers(): string[] {
    return readdirSync(this.temp).filter((name) => name.startsWith("pulse-steward-"));
  }
  close(): void {
    rmSync(this.root, { recursive: true, force: true, maxRetries: 3 });
  }
}
