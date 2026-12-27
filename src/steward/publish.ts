// SPDX-License-Identifier: MIT
// Sends thread replies and reruns. Each one is in the record before it is sent, so a crash or a
// refusal by GitHub never needs a second agent round.
import { isDeepStrictEqual } from "node:util";
import { redact } from "../util.js";
import { type StewardConfig, readStewardConfig } from "./config.js";
import type { GitHub, PullRequest, Viewer } from "./github.js";
import {
  type Pending,
  type StewardRecord,
  WATCHING,
  isBot,
  loginOf,
  newCommands,
  refusal,
  rerunId,
  rerunRevision,
  reviewRevision,
  trustedComments,
} from "./plan.js";

const MAX_TRIES = 5;

interface Publisher {
  github: GitHub;
  viewer: Viewer;
  defaultBranch: string;
  config: StewardConfig;
  signal: AbortSignal;
}

export interface Sent {
  accepted: number;
  refused: string[];
  discarded: string[];
  gaveUp: boolean;
}

class Changed extends Error {}

/** Read fresh authority and the remote target before each effect, including a retry. */
async function writeTarget(
  { github, viewer, defaultBranch, config }: Publisher,
  pr: PullRequest,
  command: number,
  head = pr.headRefOid,
): Promise<PullRequest> {
  const current = await github.repository();
  if (current.viewer.login !== viewer.login || current.viewer.canWrite === false)
    throw new Changed("The publisher changed or lost write access");
  if (
    current.defaultBranch !== defaultBranch ||
    !isDeepStrictEqual(readStewardConfig(current.files).config, config)
  )
    throw new Changed("Steward settings changed");
  const now = await github.pullRequest(pr.number);
  if (current.viewer.canWrite === null && !(now.viewerCanEditFiles && now.viewerCanLabel))
    throw new Changed("GitHub did not confirm App write capabilities for this pull request");
  if (now.state !== "OPEN") throw new Changed("The pull request is closed");
  if (now.id !== pr.id || now.headRefName !== pr.headRefName || now.headRefOid !== head)
    throw new Changed("Someone pushed in the meantime");
  if (
    !pr.baseRef ||
    now.baseRefName !== pr.baseRefName ||
    now.baseRef?.target.oid !== pr.baseRef.target.oid
  )
    throw new Changed("The base branch changed");
  if (!now.labels.nodes.some(({ name }) => name === WATCHING))
    throw new Changed("Someone removed the label");
  const author = now.author && !isBot(now.author) ? now.author.login : null;
  const canWrite = author !== null && (await github.canWrite(author, { fresh: true }));
  const refused = refusal(now, config, defaultBranch, canWrite);
  if (refused) throw new Changed(refused);
  for (const { action, author } of newCommands(now, command)) {
    if (action === "stop" && (await github.canWrite(author, { fresh: true })))
      throw new Changed(`${author} stopped it`);
  }
  return now;
}

export async function pushBlock(context: Publisher, pr: PullRequest, command: number) {
  try {
    await writeTarget(context, pr, command);
    return null;
  } catch (error) {
    if (error instanceof Changed) return error.message;
    throw error;
  }
}

async function sendReply(
  context: Publisher,
  pr: PullRequest,
  command: number,
  item: Extract<Pending, { kind: "reply" }>,
): Promise<void> {
  const { github, viewer, config } = context;
  const { evidence, seen } = item;
  if (
    !config.reply_and_resolve ||
    !config.verify.length ||
    !evidence ||
    evidence.base !== pr.baseRef?.target.oid
  )
    throw new Changed("No current verification for this reply");

  async function read(head: string) {
    const now = await writeTarget(context, pr, command, head);
    const thread = now.reviewThreads.nodes.find(({ id }) => id === item.thread);
    if (!thread) throw new Changed("The review thread disappeared");
    if (thread.isResolved) return "closed";
    const comments = thread.comments.nodes;
    const people = new Set(
      comments.flatMap(({ author }) => (author && !isBot(author) ? [author.login] : [])),
    );
    const writers = new Set<string>();
    for (const login of people)
      if (await github.canWrite(login, { fresh: true })) writers.add(login);
    const trusted = trustedComments(comments.slice(0, seen), writers);
    const revision = reviewRevision(now, config, thread, trusted, writers);
    if (revision !== evidence?.revision) throw new Changed("The review or its permissions changed");

    let answered = false;
    for (const { id, author, body } of comments.slice(seen)) {
      // Recover a lost response only when this exact reply is visible.
      if (loginOf(author) === viewer.login && body === item.body) {
        if (answered || (item.replyId && item.replyId !== id))
          throw new Changed("The reply changed");
        item.replyId = id;
        answered = true;
      } else if (!author || isBot(author) || writers.has(author.login))
        throw new Changed("The conversation changed");
    }
    if (item.replyId && !answered) throw new Changed("The reply disappeared");
    if (!answered && !thread.viewerCanReply) throw new Changed("Cannot reply to this thread");
    if (item.resolve && !thread.viewerCanResolve) throw new Changed("Cannot resolve this thread");
    return answered ? "answered" : "open";
  }

  const state = await read(evidence.head);
  if (state === "closed") return;
  if (state === "open") {
    item.replyId = await github.reply(item.thread, item.body);
    if (!item.resolve) return;
    const after = await read(evidence.head);
    if (after === "closed") return;
    if (after !== "answered") throw new Changed("Cannot confirm the reply");
  }
  if (item.resolve) await github.resolve(item.thread);
}

export async function sendPending(
  context: Publisher,
  pr: PullRequest,
  record: StewardRecord,
): Promise<Sent> {
  const { github, signal } = context;
  const sent: Sent = { accepted: 0, refused: [], discarded: [], gaveUp: false };
  const kept: Pending[] = [];
  for (const item of record.pending) {
    try {
      if (item.kind === "reply") await sendReply(context, pr, record.command, item);
      else {
        const now = await writeTarget(context, pr, record.command, item.head);
        if (item.revision !== rerunRevision(now, context.config, item.run))
          throw new Changed("The failed jobs or settings changed");
        await github.rerunFailedJobs(item.run);
        record.handled.push(...item.checks.map((check) => rerunId(pr, check)));
      }
      sent.accepted++;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof Changed) {
        sent.discarded.push(`${item.title}: ${error.message}`);
        record.failed.push(...item.ids);
        continue;
      }
      sent.refused.push(`${item.title}: ${redact((error as Error).message)}`);
      const tries = item.tries + 1;
      if (tries < MAX_TRIES) kept.push({ ...item, tries });
      else {
        sent.gaveUp = true;
        record.failed.push(...item.ids);
      }
    }
  }
  record.pending = kept;
  return sent;
}
