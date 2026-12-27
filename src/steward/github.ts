// SPDX-License-Identifier: MIT
// The GitHub operations Steward may perform. It has none that approves, merges, turns on
// auto-merge, dismisses a review, deletes a branch or changes repository rules.
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { runProcess } from "../core/executor.js";
import { redact, stripTerminalControl } from "../util.js";
import { INSTRUCTION_FILES, type RepositoryFiles } from "./config.js";

const actor = z.object({ __typename: z.string(), login: z.string() }).nullable();
const comment = z.object({
  id: z.string(),
  databaseId: z.number(),
  body: z.string(),
  author: actor,
});
const page = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });
const commentPage = z.object({ pageInfo: page, nodes: z.array(comment) });
const checkRun = z.object({
  __typename: z.literal("CheckRun"),
  name: z.string(),
  databaseId: z.number(),
  status: z.string(),
  conclusion: z.string().nullable(),
  title: z.string().nullable(),
  summary: z.string().nullable(),
  checkSuite: z.object({ workflowRun: z.object({ databaseId: z.number() }).nullable() }).nullable(),
});
const statusContext = z.object({
  __typename: z.literal("StatusContext"),
  id: z.string(),
  context: z.string(),
  state: z.string(),
  description: z.string().nullable(),
});
const pullRequest = z.object({
  id: z.string(),
  number: z.number(),
  title: z.string(),
  body: z.string(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  isDraft: z.boolean(),
  viewerCanEditFiles: z.boolean(),
  viewerCanLabel: z.boolean(),
  isCrossRepository: z.boolean(),
  mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]),
  mergeStateStatus: z.string(),
  headRefName: z.string(),
  headRefOid: z.string(),
  baseRefName: z.string(),
  baseRef: z.object({ target: z.object({ oid: z.string() }) }).nullable(),
  autoMergeRequest: z.object({ enabledAt: z.string().nullable() }).nullable(),
  author: actor,
  labels: z.object({ nodes: z.array(z.object({ name: z.string() })) }),
  timelineItems: z.object({
    nodes: z.array(z.object({ label: z.object({ name: z.string() }), actor })),
  }),
  files: z.object({ nodes: z.array(z.object({ path: z.string() })) }).nullable(),
  comments: commentPage,
  reviews: z.object({ pageInfo: page, nodes: z.array(comment.extend({ state: z.string() })) }),
  reviewThreads: z.object({
    pageInfo: page,
    nodes: z.array(
      z.object({
        id: z.string(),
        isResolved: z.boolean(),
        viewerCanReply: z.boolean(),
        viewerCanResolve: z.boolean(),
        path: z.string(),
        line: z.number().nullable(),
        comments: commentPage,
      }),
    ),
  }),
  commits: z.object({
    nodes: z.array(
      z.object({
        commit: z.object({
          statusCheckRollup: z
            .object({
              contexts: z.object({
                pageInfo: page,
                nodes: z.array(z.discriminatedUnion("__typename", [checkRun, statusContext])),
              }),
            })
            .nullable(),
        }),
      }),
    ),
  }),
});

type OpenPage = { pageInfo: z.infer<typeof page>; nodes: { number: number }[] };
export type PullRequest = z.infer<typeof pullRequest>;
export type Comment = z.infer<typeof comment>;
export interface Viewer {
  login: string;
  email: string;
  /** GitHub Apps have no repository role. Require explicit capabilities on the current PR. */
  canWrite: boolean | null;
}

const COMMENT = "id databaseId body author{__typename login}";
const PULL_REQUEST = `query($owner:String!,$name:String!,$number:Int!,$after:String,$checks:String,
  $reviews:String,$threads:String){
  repository(owner:$owner,name:$name){pullRequest(number:$number){
    id number title body state isDraft isCrossRepository mergeable mergeStateStatus
    viewerCanEditFiles viewerCanLabel
    headRefName headRefOid baseRefName baseRef{target{oid}} autoMergeRequest{enabledAt}
    author{__typename login} labels(first:100){nodes{name}} files(first:100){nodes{path}}
    timelineItems(itemTypes:[LABELED_EVENT],last:50){
      nodes{... on LabeledEvent{label{name} actor{__typename login}}}}
    comments(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{${COMMENT}}}
    reviews(first:100,after:$reviews){pageInfo{hasNextPage endCursor} nodes{${COMMENT} state}}
    reviewThreads(first:100,after:$threads){pageInfo{hasNextPage endCursor}
      nodes{id isResolved viewerCanReply viewerCanResolve path line
        comments(first:50){pageInfo{hasNextPage endCursor} nodes{${COMMENT}}}}}
    commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100,after:$checks){
      pageInfo{hasNextPage endCursor}
      nodes{__typename
        ... on CheckRun{name databaseId status conclusion title summary
          checkSuite{workflowRun{databaseId}}}
        ... on StatusContext{id context state description}}}}}}}}}}`;
const THREAD = `query($id:ID!,$after:String){node(id:$id){... on PullRequestReviewThread{
  comments(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{${COMMENT}}}}}}`;
const REPOSITORY = `query($owner:String!,$name:String!){
  viewer{login databaseId} repository(owner:$owner,name:$name){viewerPermission defaultBranchRef{name}
    config:object(expression:"HEAD:.pulse.yml"){... on Blob{text}}
    ${INSTRUCTION_FILES.map((path, i) => `file${i}:object(expression:"HEAD:${path}"){... on Blob{text}}`).join("\n")}}}`;
const OPEN = `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){
  pullRequests(states:OPEN,first:100,after:$after,orderBy:{field:UPDATED_AT,direction:DESC}){
    pageInfo{hasNextPage endCursor} nodes{number}}}}`;
const RESOLVE =
  "mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}";
const REPLY = `mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(
  input:{pullRequestReviewThreadId:$id,body:$body}){comment{id}}}`;

export const checksOf = (pr: PullRequest) =>
  pr.commits.nodes[0]?.commit.statusCheckRollup?.contexts;

const listsOf = (pr: PullRequest) =>
  [pr.comments, pr.reviews, pr.reviewThreads, checksOf(pr)].filter((list) => list !== undefined);

/** `gh` puts the job, step and time before every line. */
const LOG_PREFIX_RE = /^[^\t\n]*\t[^\t\n]*\t\uFEFF?\S+ /gm;
const TIMEOUT_MS = 60_000;
const MERGEABLE_READS = 3;
const MERGEABLE_WAIT_MS = 2_000;
const MAX_PAGES = 20;

export class GitHub {
  private readonly owner: string;
  private readonly name: string;
  private readonly writers = new Map<string, Promise<boolean>>();

  constructor(
    readonly repo: string,
    readonly host: string,
    private readonly signal: AbortSignal,
  ) {
    [this.owner = "", this.name = ""] = repo.split("/");
  }

  private async gh(args: string[], input?: unknown): Promise<string> {
    const result = await runProcess("gh", args, {
      cwd: tmpdir(),
      env: { ...process.env, GH_HOST: this.host, GH_PROMPT_DISABLED: "1" },
      stdin: input ? JSON.stringify(input) : undefined,
      timeoutMs: TIMEOUT_MS,
      signal: this.signal,
    });
    this.signal.throwIfAborted();
    if (result.exitCode === 0) return result.stdout;
    const detail = redact(stripTerminalControl(result.stderr)).replace(/\s+/g, " ").trim();
    throw new Error(`GitHub request failed: ${detail.slice(0, 300) || `exit ${result.exitCode}`}`);
  }

  private api(args: string[], input?: unknown): Promise<string> {
    return this.gh(["api", ...args, ...(input ? ["--input", "-"] : [])], input);
  }

  // Responses are validated by the callers that act on them.
  // oxlint-disable-next-line typescript/no-explicit-any
  private async graphql(query: string, variables: Record<string, unknown> = {}): Promise<any> {
    const all = { owner: this.owner, name: this.name, ...variables };
    const used = Object.fromEntries(
      Object.entries(all).filter(([key]) => query.includes(`$${key}:`)),
    );
    return JSON.parse(await this.api(["graphql"], { query, variables: used })).data;
  }

  private rest(method: string, path: string, input?: unknown) {
    return this.api(["--method", method, `repos/${this.repo}/${path}`], input);
  }

  async repository(): Promise<{ viewer: Viewer; defaultBranch: string; files: RepositoryFiles }> {
    const { viewer, repository } = await this.graphql(REPOSITORY);
    if (!repository?.defaultBranchRef) throw new Error("Repository not found or empty");
    const { login, databaseId } = viewer;
    return {
      viewer: {
        login,
        email: `${databaseId}+${login}@users.noreply.${this.host}`,
        canWrite:
          repository.viewerPermission === null
            ? null
            : ["WRITE", "MAINTAIN", "ADMIN"].includes(repository.viewerPermission),
      },
      defaultBranch: repository.defaultBranchRef.name,
      files: {
        config: repository.config?.text ?? null,
        instructions: Object.fromEntries(
          INSTRUCTION_FILES.map((path, i) => [path, repository[`file${i}`]?.text ?? null]),
        ),
      },
    };
  }

  async openPullRequests(): Promise<number[]> {
    const numbers: number[] = [];
    let after: string | null = null;
    for (;;) {
      const { pullRequests }: { pullRequests: OpenPage } = (await this.graphql(OPEN, { after }))
        .repository;
      numbers.push(...pullRequests.nodes.map(({ number }) => number));
      if (!pullRequests.pageInfo.hasNextPage) return numbers;
      after = pullRequests.pageInfo.endCursor;
    }
  }

  /** Reads every page. A partial list could hide a request or make Steward repeat work. */
  async pullRequest(number: number): Promise<PullRequest> {
    const read = async (from: Record<string, string | null> = {}) => {
      const { repository } = await this.graphql(PULL_REQUEST, { number, ...from });
      if (!repository?.pullRequest) throw new Error("Pull request not found");
      return pullRequest.parse(repository.pullRequest);
    };
    const pr = await read();
    let last = pr;
    const cursors: Record<string, string | null> = {};
    for (let i = 1; listsOf(last).some(({ pageInfo }) => pageInfo.hasNextPage); i++) {
      if (i >= MAX_PAGES) throw new Error("This pull request is too long to read safely");
      const lists = {
        after: last.comments,
        reviews: last.reviews,
        threads: last.reviewThreads,
        checks: checksOf(last),
      };
      // An empty page has no cursor. Without the previous one, a finished list would start again.
      for (const [name, list] of Object.entries(lists)) {
        cursors[name] = list?.pageInfo.endCursor ?? cursors[name] ?? null;
      }
      last = await read(cursors);
      if (
        last.headRefOid !== pr.headRefOid ||
        last.baseRefName !== pr.baseRefName ||
        last.baseRef?.target.oid !== pr.baseRef?.target.oid
      )
        throw new Error("The branch changed while reading it");
      pr.comments.nodes.push(...last.comments.nodes);
      pr.reviews.nodes.push(...last.reviews.nodes);
      pr.reviewThreads.nodes.push(...last.reviewThreads.nodes);
      checksOf(pr)?.nodes.push(...(checksOf(last)?.nodes ?? []));
    }
    for (const { id, isResolved, comments } of pr.reviewThreads.nodes) {
      let { pageInfo } = comments;
      for (let i = 1; !isResolved && pageInfo.hasNextPage; i++) {
        if (i >= MAX_PAGES) throw new Error("A review thread is too long to read safely");
        const { node } = await this.graphql(THREAD, { id, after: pageInfo.endCursor });
        const next = commentPage.parse(node?.comments);
        comments.nodes.push(...next.nodes);
        pageInfo = next.pageInfo;
      }
    }
    return pr;
  }

  /** GitHub works out conflicts only after somebody asks, so ask again for a moment. */
  async settledPullRequest(number: number): Promise<PullRequest> {
    for (let i = 1; ; i++) {
      const pr = await this.pullRequest(number);
      if (pr.state !== "OPEN" || pr.mergeable !== "UNKNOWN" || i >= MERGEABLE_READS) return pr;
      await delay(MERGEABLE_WAIT_MS, undefined, { signal: this.signal });
    }
  }

  /** GitHub reports the `maintain` role as `write` here. */
  canWrite(login: string, { fresh = false } = {}): Promise<boolean> {
    const known = this.writers.get(login);
    if (known && !fresh) return known;
    const answer = this.rest("GET", `collaborators/${encodeURIComponent(login)}/permission`).then(
      (text) => ["admin", "write"].includes(JSON.parse(text).permission),
      (error: Error) => {
        if (/HTTP 404/.test(error.message)) return false;
        this.writers.delete(login);
        throw error;
      },
    );
    this.writers.set(login, answer);
    return answer;
  }

  /** The failed steps, or the whole log when no step is marked as failed, as after a timeout. */
  async jobLog(id: number): Promise<string> {
    // `gh api` refuses to return a log with terminal colors, and most logs have them.
    const read = (part: string) =>
      this.gh(["run", "view", "--job", String(id), part, "--repo", this.repo]);
    const log = (await read("--log-failed")) || (await read("--log"));
    return stripTerminalControl(log).replace(LOG_PREFIX_RE, "");
  }
  rerunFailedJobs(run: number) {
    return this.rest("POST", `actions/runs/${run}/rerun-failed-jobs`);
  }
  async comment(number: number, body: string): Promise<number> {
    return JSON.parse(await this.rest("POST", `issues/${number}/comments`, { body })).id;
  }
  editComment(id: number, body: string) {
    return this.rest("PATCH", `issues/comments/${id}`, { body });
  }
  addLabel(number: number, label: string) {
    return this.rest("POST", `issues/${number}/labels`, { labels: [label] });
  }
  async removeLabel(number: number, label: string): Promise<void> {
    try {
      await this.rest("DELETE", `issues/${number}/labels/${encodeURIComponent(label)}`);
    } catch (error) {
      if (!/HTTP 404/.test((error as Error).message)) throw error;
    }
  }
  async reply(thread: string, body: string): Promise<string> {
    const data = await this.graphql(REPLY, { id: thread, body });
    return z.string().min(1).parse(data?.addPullRequestReviewThreadReply?.comment?.id);
  }
  async resolve(thread: string): Promise<void> {
    const data = await this.graphql(RESOLVE, { id: thread });
    const result = data?.resolveReviewThread?.thread;
    if (result?.id !== thread || result.isResolved !== true)
      throw new Error("GitHub did not confirm the resolution");
  }
}
