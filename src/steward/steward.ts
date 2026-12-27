// SPDX-License-Identifier: MIT
// Looks after open pull requests: decides, does one round of work, and reports on GitHub.
import { truncateErrorLog } from "../drivers/prompt.js";
import type { AgentDriver } from "../drivers/types.js";
import { redact } from "../util.js";
import { type StewardConfig, readStewardConfig } from "./config.js";
import { GitHub, type PullRequest, type Viewer } from "./github.js";
import {
  type Command,
  type Item,
  MARKER,
  MUTED,
  type StewardRecord,
  WATCHING,
  WORKING,
  type Work,
  checksRunning,
  encodeRecord,
  findRecord,
  findWork,
  isBot,
  newCommands,
  newRecord,
  refusal,
  rerunId,
  startsAlone,
} from "./plan.js";
import { RoundError, type RoundResult, publicText, runRound } from "./work.js";

export interface StewardOptions {
  repo: string;
  host: string;
  pr?: number;
  driver: AgentDriver;
  model?: string;
  dryRun?: boolean;
  /** Stop starting new work once this run has spent this much. */
  maxUsd?: number;
  signal: AbortSignal;
}

type StewardStatus =
  | "skipped"
  | "watching"
  | "waiting"
  | "planned"
  | "pushed"
  | "answered"
  | "failed"
  | "stopped";

export interface StewardResult {
  pr: number;
  status: StewardStatus;
  detail: string;
  head?: string;
  usd?: number;
}

const MAX_LOG_CHARS = 12_000;
const CLEANUP_TIMEOUT_MS = 10_000;

interface Context extends StewardOptions {
  github: GitHub;
  config: StewardConfig;
  instructions: string;
  viewer: Viewer;
  defaultBranch: string;
  spent: { usd: number };
}

/** One look at every open pull request, or at one of them. */
export async function* steward(
  options: StewardOptions,
  spent = { usd: 0 },
): AsyncGenerator<StewardResult> {
  const github = new GitHub(options.repo, options.host, options.signal);
  const { viewer, defaultBranch, files } = await github.repository();
  const { config, instructions } = readStewardConfig(files);
  const context = { ...options, github, config, instructions, viewer, defaultBranch, spent };
  const numbers = options.pr ? [options.pr] : await github.openPullRequests();
  for (const number of numbers) {
    options.signal.throwIfAborted();
    try {
      yield await tend(context, number);
    } catch (error) {
      options.signal.throwIfAborted();
      const detail = redact(error instanceof Error ? error.message : String(error));
      yield { pr: number, status: "failed", detail };
    }
  }
}

const hasLabel = (pr: PullRequest, name: string) => pr.labels.nodes.some((l) => l.name === name);

class Session {
  constructor(
    private readonly context: Context,
    readonly pr: PullRequest,
    readonly record: StewardRecord,
    private commentId: number | null,
    public muted: boolean,
  ) {}

  async save(line: string): Promise<void> {
    const { github, dryRun } = this.context;
    if (dryRun) return;
    const body = `${MARKER}\n**Pulse Steward** - ${line}\n\n${encodeRecord(this.record)}`;
    if (this.commentId) await github.editComment(this.commentId, body);
    else this.commentId = await github.comment(this.pr.number, body);
  }

  /** Muted sessions skip comments that only report progress. */
  async say(text: string, progress = false): Promise<void> {
    if (this.context.dryRun || (progress && this.muted)) return;
    await this.context.github.comment(this.pr.number, `${MARKER}\n${text}\n\n- Pulse Steward`);
  }

  /** Labels go first. If the rest fails, their absence still stops the next look. */
  async stop(reason: string): Promise<StewardResult> {
    if (!this.context.dryRun) {
      for (const label of [WATCHING, WORKING]) {
        if (hasLabel(this.pr, label)) await this.context.github.removeLabel(this.pr.number, label);
      }
    }
    this.record.status = "stopped";
    await this.save(`stopped. ${reason} Comment \`/steward\` to start it again.`);
    return { pr: this.pr.number, status: "stopped", detail: reason };
  }
}

const WATCH_LINE = `watching this pull request. It fixes failing checks, merge conflicts and review comments, and never approves or merges. Remove the \`${WATCHING}\` label or comment \`/steward stop\` to stop it.`;

async function writersAmong(github: GitHub, pr: PullRequest, commands: Command[]) {
  const people = new Set(commands.map(({ author }) => author));
  const authors = [
    pr.author,
    ...pr.reviews.nodes.map(({ author }) => author),
    ...pr.reviewThreads.nodes.flatMap(({ comments }) => comments.nodes.map((c) => c.author)),
  ];
  for (const author of authors) if (author && !isBot(author)) people.add(author.login);
  const writers = new Set<string>();
  for (const login of people) if (await github.canWrite(login)) writers.add(login);
  return writers;
}

/** The label starts Steward only when someone with write access added it. */
async function labelledByWriter(github: GitHub, pr: PullRequest): Promise<boolean> {
  if (!hasLabel(pr, WATCHING)) return false;
  const events = pr.timelineItems.nodes.filter(({ label }) => label.name === WATCHING);
  const actor = events.at(-1)?.actor;
  return !!actor && !isBot(actor) && github.canWrite(actor.login);
}

async function tend(context: Context, number: number): Promise<StewardResult> {
  const { github, config, viewer, defaultBranch } = context;
  const pr = await github.settledPullRequest(number);
  const skipped = (detail: string): StewardResult => ({ pr: number, status: "skipped", detail });
  const found = findRecord(pr, viewer.login);
  const record = found?.record ?? newRecord();
  const session = new Session(context, pr, record, found?.id ?? null, false);
  if (pr.state !== "OPEN") {
    if (found?.record.status !== "watching") return skipped("The pull request is not open");
    return session.stop("The pull request is closed.");
  }

  const unread = newCommands(pr, record.command);
  const writers = await writersAmong(github, pr, unread);
  const commands = unread.filter(({ author }) => writers.has(author));
  const authorCanWrite = writers.has(pr.author?.login ?? "");
  const refused = refusal(pr, config, defaultBranch, authorCanWrite);

  // Read the commands in order. The last one of each kind wins.
  let start: boolean | null = null;
  let mute: boolean | null = null;
  let stoppedBy = "";
  const instructions: Command[] = [];
  for (const command of commands) {
    if (command.action === "mute" || command.action === "unmute") mute = command.action === "mute";
    else if (command.action === "stop") {
      start = false;
      stoppedBy = command.author;
    } else {
      start = true;
      if (command.request) instructions.push(command);
    }
  }
  const before = record.command;
  record.command = Math.max(before, ...unread.map(({ id }) => id));

  const watching = found?.record.status === "watching";
  if (refused) {
    const answer = watching || (start && config.start !== "off");
    return answer ? session.stop(`${refused}.`) : skipped(refused);
  }
  if (start === false) {
    return watching || hasLabel(pr, WATCHING)
      ? session.stop(`Stopped by ${stoppedBy}.`)
      : skipped("Stopped by a comment");
  }
  if (watching && !start && !hasLabel(pr, WATCHING)) {
    return session.stop("Someone removed the label.");
  }
  if (!watching) {
    // Once stopped, it stays stopped until a person starts it again.
    if (!start && !(await labelledByWriter(github, pr)) && (found || !startsAlone(pr, config))) {
      return skipped(found ? "Stopped earlier" : "Nobody has started Steward here");
    }
    Object.assign(record, { status: "watching", rounds: 0, usd: 0 });
  }

  if (start) {
    // Somebody asks again, so what nobody could solve gets another try.
    record.handled = record.handled.filter((id) => !record.failed.includes(id));
    record.failed = [];
  }

  const work = findWork(pr, config, record, writers, instructions);
  const idle = !work.merge && work.items.length === 0;
  if (!idle && context.maxUsd !== undefined && context.spent.usd >= context.maxUsd) {
    // Nothing is saved, so the next run still sees every command.
    const detail = `This run reached its limit of $${context.maxUsd}`;
    return { pr: number, status: "waiting", detail };
  }
  session.muted = config.mute || (mute ?? hasLabel(pr, MUTED));
  if (!context.dryRun) {
    if (!hasLabel(pr, WATCHING)) await github.addLabel(number, WATCHING);
    if (mute === true) await github.addLabel(number, MUTED);
    if (mute === false) await github.removeLabel(number, MUTED);
  }
  const limit =
    record.usd >= config.max_usd_per_pr
      ? `It reached the limit of $${config.max_usd_per_pr}.`
      : record.rounds >= config.max_rounds_per_pr
        ? `It reached the limit of ${config.max_rounds_per_pr} rounds.`
        : null;
  if (!idle && limit) {
    const result = await session.stop(limit);
    await session.say(`I stopped working on this pull request. ${limit}`);
    return result;
  }
  // A push restarts every check, so wait for the full picture unless a conflict blocks them.
  const waiting = checksRunning(pr) && !work.merge && instructions.length === 0;
  if (idle || waiting) {
    if (!watching || unread.length > 0) await session.save(WATCH_LINE);
    if (!idle) return { pr: number, status: "waiting", detail: "Checks are still running" };
    return pr.mergeable === "UNKNOWN" && config.update_branch !== "never"
      ? { pr: number, status: "waiting", detail: "GitHub is still looking for conflicts" }
      : { pr: number, status: "watching", detail: "Nothing to do" };
  }
  const plan = [
    ...(work.merge ? [`Merge ${pr.baseRefName}`] : []),
    ...work.items.map((item) => item.title),
  ];
  if (context.dryRun) return { pr: number, status: "planned", detail: plan.join("; ") };
  return doRound(context, session, work, plan, before);
}

async function withLogs(github: GitHub, items: Item[]): Promise<Item[]> {
  return Promise.all(
    items.map(async (item) => {
      if (item.kind !== "check" || !item.job) return item;
      const log = await github.jobLog(item.job).catch((error: Error) => {
        return `The log is not available. ${error.message}`;
      });
      return { ...item, text: `${item.text}\n${truncateErrorLog(log, MAX_LOG_CHARS)}`.trim() };
    }),
  );
}

async function doRound(
  context: Context,
  session: Session,
  work: Work,
  plan: string[],
  commandBefore: number,
): Promise<StewardResult> {
  const { github, repo, host, config, instructions, viewer, driver, model, signal } = context;
  const { defaultBranch } = context;
  const { pr, record } = session;
  const { number } = pr;
  const command = record.command;
  const recheck = async () => {
    const now = await github.pullRequest(number);
    if (now.state !== "OPEN") return "The pull request is closed";
    if (now.headRefOid !== pr.headRefOid) return "Someone pushed in the meantime";
    if (now.baseRefName !== pr.baseRefName) return "The base branch changed";
    if (!hasLabel(now, WATCHING)) return "Someone removed the label";
    const author = now.author && !isBot(now.author) ? now.author.login : null;
    const canWrite = author !== null && (await github.canWrite(author, { fresh: true }));
    const refused = refusal(now, config, defaultBranch, canWrite);
    if (refused) return refused;
    for (const { action, author } of newCommands(now, command)) {
      if (action === "stop" && (await github.canWrite(author))) return `${author} stopped it`;
    }
    return null;
  };
  const all = [...(work.merge ? [work.mergeId] : []), ...work.items.map(({ id }) => id)];
  const finish = async (usd: number, done: boolean) => {
    record.usd += usd;
    context.spent.usd += usd;
    if (done) {
      record.handled.push(...all);
      // Everything counts as failed until GitHub has the answer, so a crash loses nothing.
      record.failed.push(...all);
      record.command = command;
    }
    await session.save(WATCH_LINE);
  };

  // Count the round before it starts, but keep its work open. If this process dies, the next look
  // tries again from the branch as it is then, and the limit still ends a crash loop.
  record.command = commandBefore;
  if (work.items.length > 0 || pr.mergeable === "CONFLICTING") record.rounds++;
  await session.save(WATCH_LINE);
  await github.addLabel(number, WORKING);
  try {
    const list = plan.map((line) => `- ${publicText(line)}`).join("\n");
    const progress = `Working on:\n${list}`;
    // A round that was cut short starts again without repeating itself.
    if (!pr.comments.nodes.at(-1)?.body.includes(progress)) await session.say(progress, true);
    let result: RoundResult;
    try {
      const items = await withLogs(github, work.items);
      result = await runRound({
        repo,
        host,
        pr,
        config,
        instructions,
        viewer,
        driver,
        model,
        signal,
        recheck,
        work: { ...work, items },
      });
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof RoundError)) throw error;
      const { message, usd, outcome } = error;
      await finish(usd, outcome === "final");
      if (outcome === "retry") return { pr: number, status: "failed", detail: message, usd };
      if (outcome === "changed") {
        await session.say(`Nothing was pushed. ${publicText(message)}.`, true);
        return { pr: number, status: "waiting", detail: message, usd };
      }
      await session.say(`This needs a person. Nothing was pushed.\n\n${publicText(message)}`);
      return { pr: number, status: "failed", detail: message, usd };
    }
    await finish(result.usd, true);
    const { solved, refused } = await publish(context, session, work, result);
    record.failed = record.failed.filter((id) => !solved.has(id));
    await session.save(WATCH_LINE);
    const { pushed, summary: detail, usd } = result;
    if (pushed) return { pr: number, status: "pushed", detail, head: pushed, usd };
    return refused
      ? { pr: number, status: "failed", detail: refused, usd }
      : { pr: number, status: "answered", detail, usd };
  } finally {
    // After Ctrl+C the shared signal is already aborted, so clean up with a short one of its own.
    const cleanup = signal.aborted
      ? new GitHub(repo, host, AbortSignal.timeout(CLEANUP_TIMEOUT_MS))
      : github;
    await cleanup.removeLabel(number, WORKING).catch(() => {});
  }
}

/** Returns the items that need nothing more, and the last request that GitHub refused. */
async function publish(
  context: Context,
  session: Session,
  work: Work,
  result: RoundResult,
): Promise<{ solved: Set<string>; refused: string | null }> {
  const { github, config } = context;
  const { pr, record } = session;
  const { pushed } = result;
  const solved = new Set(work.merge ? [work.mergeId] : []);
  const notes: string[] = [];
  const reruns = new Map<number, Item[]>();
  let attention = false;
  let refused: string | null = null;
  // One refused request must not hide the rest, least of all after a push.
  const attempt = async (title: string, items: Item[], action: () => Promise<unknown>) => {
    try {
      await action();
      for (const { id } of items) solved.add(id);
    } catch (error) {
      context.signal.throwIfAborted();
      refused = redact((error as Error).message);
      notes.push(`- ${publicText(title)}: ${publicText(refused)}`);
    }
  };
  const threads = new Map<string, number>();
  if (config.reply_and_resolve && work.items.some(({ kind }) => kind === "thread")) {
    const now = await github.pullRequest(pr.number);
    for (const { id, comments } of now.reviewThreads.nodes) threads.set(id, comments.nodes.length);
  }
  for (const item of work.items) {
    const answer = result.items.find(({ id }) => id === item.id);
    const outcome = answer?.outcome ?? "needs_human";
    const reply = publicText(answer?.reply ?? "");
    const title = publicText(item.title);
    if (item.kind === "thread") {
      const fixed = outcome === "fixed";
      // Somebody added to the thread. Leave it open, and the next look reads all of it.
      const same = threads.get(item.thread) === item.comments;
      if (!config.reply_and_resolve || !same) {
        if (outcome !== "needs_human") solved.add(item.id);
        continue;
      }
      const text = reply || (fixed ? "Fixed." : "This needs a person.");
      const commit = pushed && fixed ? ` (${pushed.slice(0, 7)})` : "";
      await attempt(item.title, [item], async () => {
        await github.reply(item.thread, `${MARKER}\n${text}${commit}`);
        if (fixed) await github.resolve(item.thread);
      });
      continue;
    }
    if (outcome === "rerun" && item.kind === "check") {
      // A push starts every check again anyway.
      if (pushed) {
        solved.add(item.id);
        notes.push(`- ${title}: runs again. ${reply}`);
        continue;
      }
      if (item.run && !record.handled.includes(rerunId(pr, item.title))) {
        reruns.set(item.run, [...(reruns.get(item.run) ?? []), item]);
        continue;
      }
    }
    if (outcome === "fixed" || outcome === "answered") solved.add(item.id);
    if (outcome !== "fixed") attention = true;
    notes.push(`- ${title}: ${reply || (outcome === "fixed" ? "fixed" : "needs a person")}`);
  }
  // GitHub refuses a second rerun while the first one is running, so ask once for each run.
  for (const [run, items] of reruns) {
    const titles = items.map(({ title }) => title);
    await attempt(`Rerun of ${titles.join(", ")}`, items, async () => {
      await github.rerunFailedJobs(run);
      record.handled.push(...titles.map((title) => rerunId(pr, title)));
      for (const { id, title } of items) {
        const reply = result.items.find((answer) => answer.id === id)?.reply ?? "";
        notes.push(`- ${publicText(title)}: runs again. ${publicText(reply)}`);
      }
    });
  }
  const summary = publicText(result.summary);
  const lines = [
    pushed ? `Pushed ${pushed}. ${summary}` : summary,
    notes.join("\n"),
    refused && "GitHub refused a request. Comment `/steward` to try it again.",
    pushed && `To undo it, comment \`/steward stop\`, then revert ${pushed.slice(0, 7)}.`,
  ];
  if (pushed || notes.length) {
    await session.say(lines.filter(Boolean).join("\n\n"), !attention && !refused);
  }
  return { solved, refused };
}
