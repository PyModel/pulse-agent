// SPDX-License-Identifier: MIT
// Sends thread replies and reruns. Each one is in the record before it is sent, so a crash or a
// refusal by GitHub never needs a second agent round.
import { redact } from "../util.js";
import type { GitHub, PullRequest } from "./github.js";
import { MARKER, type Pending, type StewardRecord, isBot, loginOf, rerunId } from "./plan.js";

const MAX_TRIES = 5;

export interface Sent {
  /** How many requests GitHub accepted. */
  accepted: number;
  /** What GitHub refused, for people to read. */
  refused: string[];
  /** Whether something was refused so often that a person has to ask again. */
  gaveUp: boolean;
}

async function sendReply(
  github: GitHub,
  pr: PullRequest,
  viewer: string,
  item: Extract<Pending, { kind: "reply" }>,
): Promise<void> {
  const thread = pr.reviewThreads.nodes.find(({ id }) => id === item.thread);
  if (!thread || thread.isResolved) return;
  let answered = false;
  for (const { author, body } of thread.comments.nodes.slice(item.seen)) {
    // The reply itself may have arrived although GitHub reported an error.
    if (loginOf(author) === viewer && body.startsWith(MARKER)) answered = true;
    // Somebody added to the thread. Leave it open, and the next look reads all of it.
    else if (author && (isBot(author) || (await github.canWrite(author.login)))) return;
  }
  if (!answered) await github.reply(item.thread, item.body);
  if (item.resolve) await github.resolve(item.thread);
}

/** `pr` must be fresh. Changes the record, which the caller saves. */
export async function sendPending(
  github: GitHub,
  pr: PullRequest,
  viewer: string,
  record: StewardRecord,
  signal: AbortSignal,
): Promise<Sent> {
  const sent: Sent = { accepted: 0, refused: [], gaveUp: false };
  const kept: Pending[] = [];
  for (const item of record.pending) {
    try {
      if (item.kind === "reply") await sendReply(github, pr, viewer, item);
      else if (item.head === pr.headRefOid) {
        await github.rerunFailedJobs(item.run);
        record.handled.push(...item.checks.map((check) => rerunId(pr, check)));
      }
      sent.accepted++;
    } catch (error) {
      signal.throwIfAborted();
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
