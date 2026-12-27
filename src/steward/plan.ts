// SPDX-License-Identifier: MIT
// Decides, without side effects, whether Steward works on a pull request and on what.
import { createHash } from "node:crypto";
import { z } from "zod";
import type { StewardConfig } from "./config.js";
import { type Comment, type PullRequest, checksOf } from "./github.js";

export const WATCHING = "pulse-steward-watching";
export const WORKING = "pulse-steward-working";
export const MUTED = "pulse-steward-muted";
const DISABLE = "<!-- pulse-steward-disable -->";
/** Starts every comment Steward writes, so that it never answers itself. */
export const MARKER = "<!-- pulse-steward -->";
const RECORD_RE = /<!-- pulse-steward-record:([A-Za-z0-9_-]+) -->/;
const MAX_HANDLED = 500;

const waiting = { title: z.string(), ids: z.array(z.string()), tries: z.number() };
const pendingSchema = z.discriminatedUnion("kind", [
  z.object({
    ...waiting,
    kind: z.literal("reply"),
    thread: z.string(),
    replyId: z.string().min(1).optional(),
    /** How many comments the thread had when the agent read it. */
    seen: z.number().int().positive(),
    // Legacy records have no evidence. They remain readable, but cannot authorize a reply.
    evidence: z
      .object({
        head: z.string().regex(/^[0-9a-f]{40}$/),
        base: z.string().regex(/^[0-9a-f]{40}$/),
        revision: z.string().regex(/^[0-9a-f]{64}$/),
      })
      .optional(),
    body: z.string(),
    resolve: z.boolean(),
  }),
  z.object({
    ...waiting,
    kind: z.literal("rerun"),
    run: z.number(),
    head: z.string(),
    revision: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    checks: z.array(z.string()),
  }),
]);
/** Something to send to GitHub that it has not accepted yet. */
export type Pending = z.infer<typeof pendingSchema>;

const recordSchema = z.object({
  status: z.enum(["watching", "stopped"]),
  /** Items that a finished round dealt with. Work that was cut short is tried again. */
  handled: z.array(z.string()),
  /** The handled items that nobody solved. A new `/steward` tries them again. */
  failed: z.array(z.string()),
  pending: z.array(pendingSchema),
  /** The last `/steward` command that was read. */
  command: z.number(),
  rounds: z.number(),
  usd: z.number(),
});
export type StewardRecord = z.infer<typeof recordSchema>;

export const newRecord = (): StewardRecord => ({
  status: "watching",
  handled: [],
  failed: [],
  pending: [],
  command: 0,
  rounds: 0,
  usd: 0,
});

export function encodeRecord(record: StewardRecord): string {
  const { handled, failed } = record;
  const kept = {
    ...record,
    handled: handled.slice(-MAX_HANDLED),
    failed: failed.slice(-MAX_HANDLED),
  };
  return `<!-- pulse-steward-record:${Buffer.from(JSON.stringify(kept)).toString("base64url")} -->`;
}

/** The record counts only in a comment that Steward's own account wrote. */
export function findRecord(
  pr: PullRequest,
  viewer: string,
): { id: number; record: StewardRecord } | null {
  for (const comment of pr.comments.nodes) {
    const encoded = RECORD_RE.exec(comment.body)?.[1];
    if (!encoded || !comment.body.startsWith(MARKER) || loginOf(comment.author) !== viewer)
      continue;
    try {
      const value = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
      return { id: comment.databaseId, record: recordSchema.parse(value) };
    } catch {
      throw new Error("Steward's record on this pull request is damaged. Delete that comment");
    }
  }
  return null;
}

type Actor = Comment["author"];
export const isBot = (author: Actor) => author?.__typename === "Bot";
/** GraphQL omits the `[bot]` suffix that people write. */
export const loginOf = (author: Actor) =>
  author ? `${author.login}${isBot(author) && !author.login.endsWith("[bot]") ? "[bot]" : ""}` : "";

export interface Command {
  id: number;
  action: "start" | "stop" | "mute" | "unmute";
  /** What the comment asks for, if anything. */
  request: string;
  author: string;
}

/**
 * Top-level comments that start with `/steward`, oldest first. `stop` counts with any text after
 * it, because working on after "stop, I will do it" is worse than stopping too often.
 */
export function newCommands(pr: PullRequest, after: number): Command[] {
  return pr.comments.nodes.flatMap(({ databaseId, body, author }) => {
    const match = /^\/steward(?:\s+([\s\S]*))?$/i.exec(body.trim());
    if (!match || databaseId <= after || !author || isBot(author)) return [];
    const text = (match[1] ?? "").trim();
    const word = /^(?:(stop)\b|(mute|unmute)[.!]?$)/i.exec(text);
    const action = (word?.[1] ?? word?.[2])?.toLowerCase() as Command["action"] | undefined;
    const request = action ? "" : text;
    return [{ id: databaseId, action: action ?? "start", request, author: author.login }];
  });
}

const FAILED = new Set(["FAILURE", "TIMED_OUT", "ERROR"]);
const DONE_STATUS = new Set(["SUCCESS", "FAILURE", "ERROR"]);

function hasFailedCheck(pr: PullRequest): boolean {
  return (checksOf(pr)?.nodes ?? []).some((check) =>
    FAILED.has((check.__typename === "CheckRun" ? check.conclusion : check.state) ?? ""),
  );
}

export function checksRunning(pr: PullRequest): boolean {
  return (checksOf(pr)?.nodes ?? []).some((check) =>
    check.__typename === "CheckRun" ? check.status !== "COMPLETED" : !DONE_STATUS.has(check.state),
  );
}

/** Why Steward must not touch this pull request, even when someone asks. */
export function refusal(
  pr: PullRequest,
  config: StewardConfig,
  defaultBranch: string,
  authorCanWrite: boolean,
): string | null {
  const author = loginOf(pr.author).toLowerCase();
  const lists = (names: string[]) => names.some((name) => name.toLowerCase() === author);
  if (config.start === "off") return "Steward is off in this repository";
  if (pr.isCrossRepository) return "The branch is in a fork";
  if (pr.headRefName === defaultBranch) return "The head is the default branch";
  if (pr.body.includes(DISABLE)) return "The description turns Steward off";
  if (lists(config.exclude_authors)) return "The author is excluded";
  if (isBot(pr.author)) return lists(config.bot_authors) ? null : "The bot is not in bot_authors";
  if (config.authors.length && !lists(config.authors)) return "The author is not in authors";
  return authorCanWrite ? null : "The author has no write access";
}

/** Whether it starts by itself on a pull request that it has never worked on. */
export function startsAlone(pr: PullRequest, config: StewardConfig): boolean {
  if (config.start !== "on" && config.start !== "on-with-drafts") return false;
  if (pr.isDraft && config.start !== "on-with-drafts") return false;
  if (!isBot(pr.author)) return true;
  return hasFailedCheck(pr) && (!pr.autoMergeRequest || config.allow_auto_merge);
}

export type Item = { id: string; title: string; text: string } & (
  | { kind: "check"; job: number | null; run: number | null }
  | { kind: "thread"; thread: string; comments: number; revision: string }
  | { kind: "review" | "instruction" }
);

export interface Work {
  /** Merge the base branch in, for a conflict or a branch that fell behind. */
  merge: boolean;
  mergeId: string;
  items: Item[];
}

const own = (comment: Comment) => comment.body.startsWith(MARKER);
/** A rerun gets a new job ID, so remember it by name to allow only one for each commit. */
export const rerunId = (pr: PullRequest, check: string) => `rerun:${pr.headRefOid}:${check}`;

function checkItems(pr: PullRequest, handled: ReadonlySet<string>): Item[] {
  return (checksOf(pr)?.nodes ?? []).flatMap((check): Item[] => {
    if (check.__typename === "StatusContext") {
      if (!FAILED.has(check.state)) return [];
      const text = check.description ?? "";
      return [
        {
          kind: "check",
          id: `check:${check.id}`,
          title: check.context,
          text,
          job: null,
          run: null,
        },
      ];
    }
    if (!FAILED.has(check.conclusion ?? "")) return [];
    const again = handled.has(rerunId(pr, check.name)) && "It failed again after a rerun.";
    const text = [again, check.title, check.summary].filter(Boolean).join("\n");
    const run = check.checkSuite?.workflowRun?.databaseId ?? null;
    const job = run && check.databaseId;
    return [{ kind: "check", id: `check:${check.databaseId}`, title: check.name, text, job, run }];
  });
}

const wanted = (author: Actor, config: StewardConfig, writers: ReadonlySet<string>) => {
  if (!author) return false;
  if (isBot(author)) return config.bot_findings;
  return config.reviewer_comments && writers.has(author.login);
};

function revision(pr: PullRequest, config: StewardConfig, inputs: unknown[]): string {
  const target = [pr.id, pr.headRefName, pr.baseRefName, pr.baseRef?.target.oid];
  return createHash("sha256")
    .update(JSON.stringify([target, config, inputs]))
    .digest("hex");
}

/** Do not replay a rerun after a different attempt, a successful check, or a policy change. */
export function rerunRevision(pr: PullRequest, config: StewardConfig, run: number): string {
  const jobs = checkItems(pr, new Set()).flatMap((item) =>
    item.kind === "check" && item.run === run ? [[item.id, item.title]] : [],
  );
  return revision(pr, config, [run, jobs]);
}

export function trustedComments(comments: Comment[], writers: ReadonlySet<string>) {
  return comments.filter(({ author }) => isBot(author) || writers.has(author?.login ?? ""));
}

/** Keep a digest rather than copying reviewer text into the public record. */
export function reviewRevision(
  pr: PullRequest,
  config: StewardConfig,
  thread: Pick<PullRequest["reviewThreads"]["nodes"][number], "id" | "path">,
  comments: Comment[],
  writers: ReadonlySet<string>,
): string {
  const inputs = comments.map(({ id, body, author }) => [
    id,
    body,
    loginOf(author),
    writers.has(author?.login ?? ""),
  ]);
  return revision(pr, config, [thread.id, thread.path, inputs]);
}

function feedbackItems(
  pr: PullRequest,
  config: StewardConfig,
  writers: ReadonlySet<string>,
): Item[] {
  const threads = pr.reviewThreads.nodes.flatMap((thread): Item[] => {
    // Text from people without write access never reaches the agent, and cannot hide a request.
    const trusted = trustedComments(thread.comments.nodes, writers);
    const last = trusted.at(-1);
    if (thread.isResolved || !last || own(last) || !wanted(last.author, config, writers)) return [];
    const text = trusted.map((entry) => `${loginOf(entry.author)}: ${entry.body}`).join("\n\n");
    const title = `Review comment on ${thread.path}${thread.line ? `:${thread.line}` : ""}`;
    return [
      {
        kind: "thread",
        id: `thread:${last.id}`,
        title,
        text,
        thread: thread.id,
        comments: thread.comments.nodes.length,
        revision: reviewRevision(pr, config, thread, trusted, writers),
      },
    ];
  });
  const reviews = pr.reviews.nodes.flatMap((review): Item[] => {
    if (own(review) || !review.body.trim()) return [];
    // Bots put their findings in threads. Their other reviews are summaries, often after each push.
    const asksForWork = isBot(review.author)
      ? ["CHANGES_REQUESTED"]
      : ["CHANGES_REQUESTED", "COMMENTED"];
    if (!asksForWork.includes(review.state)) return [];
    if (!wanted(review.author, config, writers)) return [];
    const title = `Review by ${loginOf(review.author)}`;
    return [{ kind: "review", id: `review:${review.id}`, title, text: review.body }];
  });
  return [...threads, ...reviews];
}

/** Everything on the pull request that Steward has not attempted yet. */
export function findWork(
  pr: PullRequest,
  config: StewardConfig,
  record: StewardRecord,
  writers: ReadonlySet<string>,
  instructions: Command[],
): Work {
  const handled = new Set(record.handled);
  const conflict = pr.mergeable === "CONFLICTING";
  const behind = pr.mergeStateStatus === "BEHIND";
  const mergeId = `merge:${pr.headRefOid}:${pr.baseRef?.target.oid}`;
  const items: Item[] = [
    ...instructions.map(({ id, request, author }): Item => ({
      kind: "instruction",
      id: `instruction:${id}`,
      title: `Request from ${author}`,
      text: request,
    })),
    ...(config.checks ? checkItems(pr, handled) : []),
    ...feedbackItems(pr, config, writers),
  ];
  return {
    merge:
      !!pr.baseRef &&
      !handled.has(mergeId) &&
      ((conflict && config.update_branch !== "never") ||
        (behind && config.update_branch === "behind")),
    mergeId,
    items: items.filter(({ id }) => !handled.has(id)),
  };
}
