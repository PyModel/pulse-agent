// Real sessions: today's pr-shepherd runs on jonathanong/pr-shepherd PRs, as
// worked examples next to the synthetic scenarios.
//
//   node evals/tokens/sessions.mjs --extract --transcripts <dir> --logs <dir> \
//     --prdata <dir> --prs 520,521 [--until <ISO>]
//
// reads three local sources and writes data/real-sessions.json:
//
//   transcripts  a Claude Code session, as <dir>/<id> for <id>.jsonl (the
//                coordinator) and <id>/subagents/*.jsonl; --exclude skips
//                subagents by id
//   logs         pr-shepherd's per-worktree debug logs ($PR_SHEPHERD_STATE_DIR/
//                <owner>/<repo>/worktrees/*.md): one entry per GitHub request
//   prdata       one <pr>.json per PR: the PR's threads, comments, reviews and
//                check runs, as fetched once with `gh api graphql` (see README.md)
//
// The JSON holds numbers only: counts, character lengths, seconds since the
// PR's first poll, token usage. No text, IDs, logins, paths or timestamps. The
// bench reads only the JSON, so CI stays offline.
//
// Without --extract, `realSessions()` replays each PR's timeline through the
// bench's per-call models (lib.mjs) for all three arms. The measured
// pr-shepherd numbers calibrate the model; they are never compared with the
// modeled baselines.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ISSUE_FOR } from "./gate.mjs";
import {
  DATA_DIR,
  MODEL,
  READY_MERGEABILITY_REST,
  SHEPHERD_RECEIPT_TICK_API,
  SHEPHERD_TICK_API,
  apiTotals,
  applyReviewGraphqlReads,
  cost,
  ghPrChecks,
  ghPrView,
  ghThreads,
  ghThreadsCmd,
  ghViewCmd,
  gql,
  mcpCheckRuns,
  mcpComments,
  mcpGet,
  mcpReviewThreads,
  mcpReviews,
  readJson,
  recordedAction,
} from "./lib.mjs";
import { MUTATION_OPS, extract } from "./session-extraction.mjs";

export const REAL_SESSIONS_FILE = "real-sessions.json";

// --- model: replay a real timeline --------------------------------------------------

const fill = (n, c = "x") => c.repeat(Math.max(0, n));
/** An `n`-character ID, distinct per item index `i`. */
const fakeId = (prefix, n, i = "") =>
  `${prefix}${fill(n - prefix.length - String(i).length, "A")}${i}`;

/** How many `key` mutations the timeline's applies had finished by second `t`. */
const appliedBy = (pr, t, key) =>
  pr.invocations
    .filter((i) => i.apply && !i.apply.failed && i.t + i.seconds <= t)
    .reduce((s, i) => s + i.apply[key], 0);

/**
 * Whether each item had its status (`has`) by second `t`. The PR dump holds
 * only its own statuses, so the timeline's applies are taken to have set them
 * earliest item first: items that end with the status, then (a dump taken
 * before a later apply) items that do not. Items beyond what the applies
 * account for (resolved by a poll's auto-resolve or by hand) keep their dumped
 * status throughout.
 */
function statusAt(pr, t, items, has, key) {
  const done = appliedBy(pr, t, key);
  const total = appliedBy(pr, Infinity, key);
  const rank = new Map(statusOrder(items, has).map((i, r) => [i, r]));
  return items.map((item, i) => {
    const r = rank.get(i);
    return r < done || (has(item) && r >= total);
  });
}

/** Item indices in the order `statusAt` takes the applies to have set them. */
const statusOrder = (items, has) =>
  [...items.keys()].sort((a, b) => has(items[b]) - has(items[a]) || a - b);

/**
 * The item indices one apply's `count` mutations hit: the next ones in
 * `statusAt`'s order. Mutations past the dumped items hit nothing a baseline
 * observed, so they are dropped rather than given invented IDs.
 */
function applyTargets(pr, inv, items, has, key, count) {
  const before = appliedBy(pr, inv.t + inv.seconds, key) - inv.apply[key];
  const order = statusOrder(items, has);
  return order.slice(before, before + count);
}

/** The PR's GitHub state at second `t`, rebuilt from sizes with filler text. */
export function stateAt(pr, t) {
  const c = pr.content;
  // Before the first recorded commit (a later rebase replaced the ones polled),
  // the head's checks are unknown: none are replayed rather than future ones.
  const commit = c.commits.filter((k) => k.t <= t).at(-1) ?? { checks: [] };
  const resolved = statusAt(pr, t, c.threads, (th) => th.resolved, "resolves");
  const minimized = statusAt(pr, t, c.comments, (k) => k.minimized, "minimizes");
  const dismissed = statusAt(pr, t, c.reviews, (r) => r.state === "DISMISSED", "dismissals");
  return {
    repo: "owner/repo",
    number: pr.pr,
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: null,
    headRefOid: fill(40, "a"),
    headRefName: "feature",
    baseRefName: "main",
    prTitle: fill(c.titleChars),
    // The baselines' PR body: pr-shepherd's own journal is not in it.
    prBody: fill(c.bodyChars - (c.journalChars ?? 0)),
    reviewThreads: c.threads
      .map((th, i) => ({ th, i }))
      .filter(({ th }) => th.comments[0].t <= t)
      .map(({ th, i }) => ({
        id: fakeId("PRRT_", 22, i),
        isResolved: resolved[i],
        isOutdated: th.outdated,
        path: fill(th.pathChars, "p"),
        line: th.hasLine ? 10 : null,
        comments: th.comments
          .filter((k) => k.t <= t)
          .map((k, j) => ({ k, id: 4238000000 + i * 50 + j }))
          .map(({ k, id }) => ({
            id,
            author: "reviewer[bot]",
            body: fill(k.chars),
            // Same length, but ending in the `#discussion_r<id>` anchor MCP's
            // reply tool takes its comment ID from.
            url: `${fill(k.urlChars - `#discussion_r${id}`.length, "u")}#discussion_r${id}`,
            createdAt: "2026-10-10T18:00:00Z",
          })),
      })),
    comments: c.comments
      .map((k, i) => ({ ...k, i, minimized: minimized[i] }))
      .filter((k) => k.t <= t)
      .map((k) => ({
        id: fakeId("IC_", 26, k.i),
        author: "reviewer[bot]",
        authorType: "Bot",
        body: fill(k.chars),
        url: fill(k.urlChars, "u"),
        createdAtUnix: 1791000000,
        isMinimized: k.minimized,
      })),
    changesRequestedReviews: [],
    reviewSummaries: [],
    historyReviews: c.reviews
      // A bot review pr-shepherd dismissed was requesting changes until then,
      // whether the dump came before or after the dismissal.
      .map((r, i) => ({
        ...r,
        i,
        state: dismissed[i] ? "DISMISSED" : r.state === "DISMISSED" ? "CHANGES_REQUESTED" : r.state,
      }))
      .filter((r) => r.t <= t)
      .map((r) => ({
        id: fakeId("", 20, r.i),
        author: "reviewer[bot]",
        body: fill(r.chars),
        state: r.state,
      })),
    checks: commit.checks.map((k) => ({
      name: fill(k.nameChars, "n"),
      status: k.done != null && k.done <= t ? "COMPLETED" : "IN_PROGRESS",
      conclusion: k.done != null && k.done <= t ? (k.ok ? "SUCCESS" : "FAILURE") : null,
      detailsUrl: fill(k.urlChars, "u"),
    })),
  };
}

const call = (phase, cmd, out, extra = {}) => ({
  phase,
  via: "bash",
  cmd,
  out,
  ...extra,
});
const mcp = (phase, tool, args, out) => ({
  phase,
  via: "mcp",
  cmd: `${tool} ${JSON.stringify({ owner: "owner", repo: "repo", ...args })}`,
  out,
});
const ghObserve = (s, phase) => [
  call(phase, ghViewCmd(s), ghPrView(s)),
  call(phase, ghThreadsCmd(s), ghThreads(s)),
];
/** MCP's observation; `checksRead` skips the check runs a last wait just read. */
const mcpObserve = (s, phase, checksRead = false) =>
  [
    ["get", mcpGet],
    ...(checksRead ? [] : [["get_check_runs", mcpCheckRuns]]),
    ["get_review_comments", mcpReviewThreads],
    ["get_reviews", mcpReviews],
    ["get_comments", mcpComments],
  ].map(([method, render]) =>
    mcp(phase, "pull_request_read", { method, pullNumber: s.number }, render(s)),
  );

const REPLY = "Fixed in the latest commit.";
/** A 40-character head SHA, as `--require-sha` carries one. */
const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
const MINIMIZE_OUT = JSON.stringify({
  data: { minimizeComment: { minimizedComment: { isMinimized: true } } },
});
const DISMISS_OUT = JSON.stringify({
  data: { dismissPullRequestReview: { pullRequestReview: { state: "DISMISSED" } } },
});
const RESOLVE_OUT = JSON.stringify({
  data: { resolveReviewThread: { thread: { isResolved: true } } },
});

/**
 * One invocation of the real timeline, played three ways. Baselines read the
 * state each pr-shepherd invocation read, wait the ticks it waited, and issue
 * each mutation its `apply review` batched. A journal append has no baseline
 * counterpart, so only pr-shepherd pays for it.
 */
function stepArms(pr, inv) {
  const end = inv.t + inv.seconds;
  const s = stateAt(pr, end);
  const n = pr.pr;
  if (inv.kind === "poll") {
    const waits = Math.max(0, inv.ticks - 1);
    // Each wait ends one interval after the previous tick.
    // The final wait ends at the invocation's end, its last tick.
    const tickTimes = Array.from({ length: waits }, (_, i) =>
      i === waits - 1 ? Math.max(end, inv.t + 60 * (i + 1)) : inv.t + 60 * (i + 1),
    );
    // `gh pr checks --watch` returns at once when no check is pending, so a
    // wait with nothing pending (shepherd's debounce) is a plain sleep for gh.
    // Consecutive waits of one kind form one call, in timeline order.
    const pending = (t) => stateAt(pr, t).checks.some((k) => k.status !== "COMPLETED");
    const runs = [];
    tickTimes.forEach((t, i) => {
      const prev = i ? tickTimes[i - 1] : inv.t;
      const watch = pending(prev);
      const last = runs.at(-1);
      if (last?.watch === watch) last.times.push(t);
      else runs.push({ watch, prev, times: [t] });
    });
    // Each baseline reads the checks the first tick read before its first wait;
    // a watch prints them on start, so only a leading sleep needs the read.
    const ghStart = runs[0] && !runs[0].watch ? 1 : 0;
    const ghWaits = runs.map(({ watch, prev, times }, j) => {
      const i = j + ghStart;
      return watch
        ? // One query on start, then one per refresh, each reprinting the table.
          // Checks can still be pending when the poll returns, so the watch is
          // bounded to end with it.
          call(
            i + 1,
            `timeout ${times.at(-1) - prev} gh pr checks ${n} -R owner/repo --watch --interval 60`,
            [prev, ...times].map((t) => ghPrChecks(stateAt(pr, t))).join("\n"),
            { api: gql(times.length + 1) },
          )
        : call(i + 1, `sleep ${times.at(-1) - prev}`, "");
    });
    if (ghStart)
      ghWaits.unshift(call(1, `gh pr checks ${n} -R owner/repo`, ghPrChecks(stateAt(pr, inv.t))));
    return {
      shepherd: [
        call(
          1,
          `pr-shepherd ${n} --interval 60s --timeout 4.5m --quiet-status${inv.untilTerminal ? " --until-terminal" : ""}`,
          fill(inv.outChars ?? 0),
          {
            // Each tick is one point: a fingerprint miss continues the same
            // BatchPr request, and a ready-delay CANCEL's receipt query is one
            // point too (docs/graphql-usage.md). A READY tick re-reads
            // mergeability over REST; a ready-delay CANCEL reached READY first.
            // BatchPr's supplements are not charged: the logs do not say which
            // state triggered them. Each mutation request a tick sent
            // (auto-resolve, journal) is one point.
            api: {
              graphqlPoints:
                SHEPHERD_TICK_API.graphqlPoints * inv.ticks +
                (inv.graphqlMutations ?? 0) +
                (inv.readyDelayElapsed
                  ? SHEPHERD_RECEIPT_TICK_API.graphqlPoints - SHEPHERD_TICK_API.graphqlPoints
                  : 0),
              restCore:
                // MARK_READY is acted on from a READY status, after the same refresh.
                ["READY", "MARK_READY"].includes(inv.action) || inv.readyDelayElapsed
                  ? READY_MERGEABILITY_REST
                  : 0,
            },
          },
        ),
      ],
      gh: [...ghWaits, ...ghObserve(s, ghWaits.length + 1)],
      mcp: [
        ...[waits ? inv.t : null, ...tickTimes]
          .filter((t) => t != null)
          .flatMap((t, i) => [
            ...(i ? [call(2 * i, `sleep ${t - (i > 1 ? tickTimes[i - 2] : inv.t)}`, "")] : []),
            mcp(
              2 * i + 1,
              "pull_request_read",
              { method: "get_check_runs", pullNumber: n },
              mcpCheckRuns(stateAt(pr, t)),
            ),
          ]),
        // The last wait's check-run read is the final tick's.
        ...mcpObserve(s, waits ? 2 * waits + 2 : 1, waits > 0),
      ],
    };
  }
  if (inv.kind === "journal")
    return {
      shepherd: [
        call(1, `pr-shepherd apply journal ${n} --message "${fill(80)}"`, fill(inv.outChars ?? 0), {
          api: gql(2),
        }),
      ],
      gh: [],
      mcp: [],
    };
  const a = inv.apply;
  const ids = (flag, prefix, len, count) =>
    count
      ? ` --${flag} ${Array.from({ length: count }, (_, j) => fakeId(prefix, len, j)).join(",")}`
      : "";
  const mutations = a.replies + a.resolves + a.minimizes + a.dismissals;
  // As scenarios.mjs's shepherdApply: the reads `applyReviewGraphqlReads`
  // models (the preflight with 1 to 20 replies, otherwise the head-SHA,
  // transcript and recovery reads), then one request per 10 mutations.
  const reads = applyReviewGraphqlReads(a);
  return {
    shepherd: [
      call(
        1,
        `pr-shepherd apply review ${n}${ids("reply-thread-ids", "PRRT_", 22, a.replies)}${ids("resolve-thread-ids", "PRRT_", 22, a.resolves)}${ids("minimize-comment-ids", "IC_", 26, a.minimizes)}${ids("dismiss-review-ids", "PRR_", 24, a.dismissals)}${a.replies || a.dismissals ? ` --message "${REPLY}"` : ""}${a.requireSha ? ` --require-sha "${HEAD_SHA}"` : ""}`,
        fill(inv.outChars ?? 0),
        // A failed attempt mutated nothing; it paid one point per read it sent.
        {
          api: gql(a.failed ? (inv.graphqlRequests ?? 0) : reads + Math.ceil(mutations / 10)),
        },
      ),
    ],
    // A failed attempt applied nothing, so the baselines have nothing to repeat.
    ...(a.failed ? { gh: [], mcp: [] } : baselineApply(pr, inv)),
  };
}

/**
 * The baselines' calls for one successful `apply review`, on the IDs the
 * replayed state shows for the items it hits. Replies go to the threads it
 * resolves, in the same order.
 */
function baselineApply(pr, inv) {
  const n = pr.pr;
  const a = inv.apply;
  const c = pr.content;
  const threads = applyTargets(
    pr,
    inv,
    c.threads,
    (th) => th.resolved,
    "resolves",
    Math.max(a.replies, a.resolves),
  );
  const replied = threads.slice(0, a.replies);
  const resolved = threads.slice(0, a.resolves);
  const minimized = applyTargets(pr, inv, c.comments, (k) => k.minimized, "minimizes", a.minimizes);
  const dismissed = applyTargets(
    pr,
    inv,
    c.reviews,
    (r) => r.state === "DISMISSED",
    "dismissals",
    a.dismissals,
  );
  return {
    gh: [
      ...replied.map((i) =>
        call(
          1,
          `gh api --silent -X POST repos/owner/repo/pulls/${n}/comments/${4238000000 + i * 50}/replies -f body='${REPLY}'`,
          "",
        ),
      ),
      ...resolved.map((i) =>
        call(
          1,
          `gh api graphql -f query='mutation { resolveReviewThread(input: {threadId: "${fakeId("PRRT_", 22, i)}"}) { thread { isResolved } } }'`,
          RESOLVE_OUT,
        ),
      ),
      ...minimized.map((i) =>
        call(
          1,
          `gh api graphql -f query='mutation { minimizeComment(input: {subjectId: "${fakeId("IC_", 26, i)}", classifier: RESOLVED}) { minimizedComment { isMinimized } } }'`,
          MINIMIZE_OUT,
        ),
      ),
      ...dismissed.map((i) =>
        call(
          1,
          // On the review node ID the observation shows (`PRR_` + its ID).
          `gh api graphql -f query='mutation { dismissPullRequestReview(input: {pullRequestReviewId: "PRR_${fakeId("", 20, i)}", message: "${REPLY}"}) { pullRequestReview { state } } }'`,
          DISMISS_OUT,
        ),
      ),
    ],
    // github-mcp-server has no minimize or review-dismiss tool: the MCP arm skips
    // both, which only flatters it.
    mcp: [
      ...replied.map((i) =>
        mcp(
          1,
          "add_reply_to_pull_request_comment",
          { pullNumber: n, commentId: 4238000000 + i * 50, body: REPLY },
          JSON.stringify({ id: "4238000000", url: fill(70, "u") }),
        ),
      ),
      ...resolved.map((i) =>
        mcp(
          1,
          "resolve_review_thread",
          { threadID: fakeId("PRRT_", 22, i) },
          "review thread resolved successfully",
        ),
      ),
    ],
  };
}

const ARMS = ["shepherd", "gh", "mcp"];
const SUM_KEYS = ["calls", "turns", "toolTokens", "ite", "graphqlPoints", "restCore"];

/**
 * The measured characters per token: pr-shepherd's own output, and tool output
 * overall (the baselines' ratio; MCP's own is unmeasured).
 */
export function measuredCharsPerToken(data = readJson(REAL_SESSIONS_FILE)) {
  return {
    shepherd: data.charsPerToken.shepherd?.charsPerToken ?? null,
    baseline: data.charsPerToken.noThinking?.charsPerToken ?? null,
  };
}

/**
 * Run `fn` with result tokens counted at `cpt` characters each (the model's own
 * when null). Commands and schemas keep the model's ratio: `cpt` is measured
 * on tool results only. `cliCpt`, when given, counts pr-shepherd's own output
 * (lib.mjs's isShepherdOutput) at its own ratio instead.
 */
export function atCharsPerToken(cpt, fn, cliCpt = null) {
  if (cpt == null) return fn();
  const saved = MODEL.charsPerToken;
  MODEL.inputCharsPerToken = saved;
  MODEL.charsPerToken = cpt;
  if (cliCpt != null) MODEL.cliCharsPerToken = cliCpt;
  try {
    return fn();
  } finally {
    MODEL.charsPerToken = saved;
    delete MODEL.inputCharsPerToken;
    delete MODEL.cliCharsPerToken;
  }
}

/**
 * Replay every PR's timeline through the bench models. `cpt` maps an arm to the
 * characters per token its output is counted at.
 */
export function realSessions(data = readJson(REAL_SESSIONS_FILE), cpt = {}) {
  const rows = data.prs.map((pr) => {
    const steps = pr.invocations;
    const sum = Object.fromEntries(
      ARMS.map((a) => [a, Object.fromEntries(SUM_KEYS.map((k) => [k, 0]))]),
    );
    // An invocation whose output was not captured has no known result size:
    // its comparison is left out on every arm rather than replayed as empty.
    let uncaptured = 0;
    for (const inv of steps) {
      if (inv.outChars == null) {
        uncaptured++;
        continue;
      }
      const arms = stepArms(pr, inv);
      for (const a of ARMS) {
        if (!arms[a].length) continue;
        const c = atCharsPerToken(cpt[a], () => cost(arms[a]));
        const api = apiTotals(arms[a]);
        for (const k of ["calls", "turns", "toolTokens", "ite"]) sum[a][k] += c[k];
        sum[a].graphqlPoints += api.graphqlPoints;
        sum[a].restCore += api.restCore;
      }
    }
    const polls = steps.filter((i) => i.kind === "poll");
    const m = pr.measured;
    const measuredApi = steps.reduce(
      (t, i) => ({
        graphqlCost: t.graphqlCost + i.graphqlCost,
        graphqlMutations: t.graphqlMutations + i.graphqlMutations,
        restRequests: t.restRequests + i.restRequests,
        graphqlNoCost: t.graphqlNoCost + i.graphqlNoCost,
      }),
      {
        graphqlCost: 0,
        graphqlMutations: 0,
        restRequests: 0,
        graphqlNoCost: 0,
      },
    );
    return {
      pr: pr.pr,
      rounds: Math.max(
        1,
        polls.filter((i) => ["READY", "CANCEL", "ESCALATE"].includes(i.action)).length,
      ),
      polls: polls.length,
      applies: steps.length - polls.length,
      ticks: polls.reduce((s, i) => s + i.ticks, 0),
      triage: polls.filter((i) => recordedAction(i.action) === "TRIAGE").length,
      // TRIAGE polls that ended with a failed check: a baseline would fetch
      // the failed job's log, which the replay does not model.
      failedCheckFixes: polls.filter(
        (i) =>
          recordedAction(i.action) === "TRIAGE" &&
          stateAt(pr, i.t + i.seconds).checks.some((k) => k.conclusion === "FAILURE"),
      ).length,
      threads: pr.content.threads.length,
      comments: pr.content.comments.length,
      ...(uncaptured && { uncaptured }),
      measured: {
        shepherd: m.shepherd ?? null,
        common: m.common ?? null,
        overhead: m.overhead ?? null,
        api: measuredApi,
      },
      modeled: sum,
    };
  });
  return { rows, data };
}

/** Every real-session metric on which modeled pr-shepherd costs more than a modeled baseline. */
export function realSessionLosses(rows) {
  const losses = [];
  for (const r of rows)
    for (const b of ["gh", "mcp"])
      for (const k of SUM_KEYS)
        if (r.modeled.shepherd[k] > r.modeled[b][k])
          losses.push({
            where: `real:${r.pr}`,
            metric: k,
            baseline: b,
            ours: r.modeled.shepherd[k],
            theirs: r.modeled[b][k],
          });
  return losses;
}

// --- report section ------------------------------------------------------------------

const num = (n) => Math.round(n).toLocaleString("en-US");
const pct = (ours, base) => {
  const f = base === 0 ? 0 : 1 - ours / base;
  const p = Math.round(f * 100);
  return p === 0 ? "0%" : `${p > 0 ? "−" : "+"}${Math.abs(p)}%`;
};

// GraphQL operations a poll tick sends besides the fingerprint.
const SNAPSHOT_QUERY_OPS = new Set([
  "BatchPr",
  "BaseBehind",
  "CheckRunAnnotationsBatch",
  "CommitCheckContexts",
]);
const QUERY_CATEGORIES = [
  ["PrFingerprint", (kind, op) => op === "PrFingerprint"],
  ["BatchPr and its supplements", (kind, op) => SNAPSHOT_QUERY_OPS.has(op)],
  ["review/resolve fetch", (kind) => kind === "resolve"],
  ["`apply review` reads", (kind) => kind === "review"],
  ["stack summary", (kind, op) => /^Poll(Stack|Summary)/.test(op)],
  ["other", () => true],
];

/** The measured GraphQL query points split by operation, against the modeled tick cost. */
function graphqlBreakdown(data) {
  const cats = new Map(QUERY_CATEGORIES.map(([name]) => [name, { ops: new Map(), n: 0, cost: 0 }]));
  let ticks = 0;
  let modeledPolls = 0;
  const mutations = new Map();
  for (const pr of data.prs)
    for (const inv of pr.invocations) {
      if (inv.kind === "poll") {
        ticks += inv.ticks;
        // Queries only, as the measured total: less the mutation points.
        modeledPolls +=
          apiTotals(stepArms(pr, inv).shepherd).graphqlPoints - (inv.graphqlMutations ?? 0);
      }
      for (const [op, [n, cost]] of Object.entries(inv.graphqlByOp ?? {})) {
        if (MUTATION_OPS.has(op)) {
          const where =
            inv.kind === "review"
              ? "`apply review`"
              : inv.kind === "poll"
                ? "polls"
                : `\`apply ${inv.kind}\``;
          mutations.set(`${op} from ${where}`, (mutations.get(`${op} from ${where}`) ?? 0) + n);
          continue;
        }
        const [name] = QUERY_CATEGORIES.find(([, test]) => test(inv.kind, op));
        const c = cats.get(name);
        const o = c.ops.get(op) ?? { n: 0, cost: 0 };
        c.ops.set(op, { n: o.n + n, cost: o.cost + cost });
        c.n += n;
        c.cost += cost;
      }
    }
  const all = [...cats.values()].reduce((s, c) => s + c.cost, 0);
  const per = (x) => (x / ticks).toFixed(2);
  const opList = (c) =>
    [...c.ops]
      .sort((a, b) => b[1].cost - a[1].cost)
      .map(([op, o]) => `${op} ${num(o.n)} / ${num(o.cost)}`)
      .join(", ");
  const out = [
    "### GraphQL points by query",
    "",
    `The ${num(all)} measured query points, by the operation each request names (mutations excluded). Per tick divides by the ${num(ticks)} poll ticks.`,
    "",
    "| queries | requests | points | per tick | operations: requests / points |",
    "| --- | --- | --- | --- | --- |",
  ];
  const empty = [];
  for (const [name, c] of cats) {
    if (!c.n) {
      empty.push(name);
      continue;
    }
    out.push(`| ${name} | ${num(c.n)} | ${num(c.cost)} | ${per(c.cost)} | ${opList(c)} |`);
  }
  out.push("");
  if (empty.length)
    out.push(
      `No request fell under ${empty.join(" or ")}: the extractor keeps only polls and \`apply\` runs, so it records none of those commands.`,
      "",
    );
  if (mutations.size)
    out.push(
      `Mutations log no cost and are not in the table. Requests: ${[...mutations].map(([k, n]) => `${k} ${num(n)}`).join(", ")}.`,
      "",
    );
  const tickCats = ["PrFingerprint", "BatchPr and its supplements"].map((n) => cats.get(n));
  const tickCost = tickCats.reduce((s, c) => s + c.cost, 0);
  const nonTick = all - tickCost;
  const gap = all - modeledPolls;
  const batch = cats.get("BatchPr and its supplements");
  const batchPr = batch.ops.get("BatchPr")?.cost ?? 0;
  const supplements = batch.cost - batchPr;
  const fp = cats.get("PrFingerprint").cost;
  out.push(
    `The model charges ${num(modeledPolls)} points for these polls (${per(modeledPolls)} per tick), ${num(gap)} short of the measured total. ${
      nonTick >= gap
        ? `The ${num(nonTick)} points outside the tick queries account for that gap.`
        : `The ${num(nonTick)} points outside the tick queries do not account for it: the tick itself costs more than modeled. A real tick spent ${per(tickCost)} points (${num(tickCost)} over ${num(ticks)} ticks): the fingerprint and BatchPr ${num(fp + batchPr)} points (${per(fp + batchPr)} per tick), ${fp + batchPr <= modeledPolls ? "within" : "above"} the model's charge, plus ${num(supplements)} (${per(supplements)} per tick) for BatchPr's supplements (${[
            ...batch.ops,
          ]
            .filter(([op]) => op !== "BatchPr")
            .map(([op, o]) => `${op} ${num(o.cost)}`)
            .join(
              ", ",
            )}), which the replay does not charge: the logs do not say which state triggered them, and the bench charges them only in scenarios whose state does.${fp ? " The logs predate #542, which folded `PrFingerprint` into BatchPr's first page and reads a lone annotation inline; the model charges the current per-tick cost." : ""}`
    }`,
  );
  return out;
}

/** The REPORT.md section, as lines. */
export function realSessionsSection({ rows, data } = realSessions()) {
  const out = [];
  const total = (f) => rows.reduce((s, r) => s + f(r), 0);
  const T = Object.fromEntries(
    ARMS.map((a) => [
      a,
      Object.fromEntries(SUM_KEYS.map((k) => [k, total((r) => r.modeled[a][k])])),
    ]),
  );
  const cpt = data.charsPerToken;
  out.push("## Real sessions", "");
  out.push(
    `Today's pr-shepherd runs on ${rows.length} real PRs (#${rows.map((r) => r.pr).join(", #")}), rebuilt from the agents' transcripts and pr-shepherd's debug logs by \`sessions.mjs --extract\`. Each PR's timeline (every poll with its ticks and action, every \`apply\` with its mutations) is replayed through this report's per-call models for all three arms. The baselines read the PR's real thread, comment, review and check sizes as of each step. pr-shepherd's modeled output is its real output length. Items are resolved, minimized or dismissed as the timeline's applies reach them, earliest first, since the PR dumps hold only the statuses at dump time; an \`apply\` that sent no mutation applied nothing. The data is [data/real-sessions.json](data/real-sessions.json); it holds numbers only.`,
    "",
    `**The timelines are reconstructed, not exact.** Concurrent invocations interleave in one debug log and number their requests alike, so across the ${num(data.sources.debugLogs)} debug logs (in-scope PRs and others alike) ${num(data.sources.heuristicAttributions)} requests, responses or outputs matched more than one open invocation and were assigned by heuristic (the PR their variables name, then the latest active). Those picks set per-PR ticks, output lengths and measured API counts.`,
    "",
  );
  const uncaptured = rows.filter((r) => r.uncaptured);
  if (uncaptured.length)
    out.push(
      `**Steps without a captured output are left out.** ${total((r) => r.uncaptured ?? 0)} invocations (${uncaptured.map((r) => `#${r.pr}: ${r.uncaptured}`).join(", ")}) have no output in the debug logs, so their result size is unknown. The modeled columns leave them out on every arm rather than replay pr-shepherd's result as empty.`,
      "",
    );
  const failedFixes = rows.filter((r) => r.failedCheckFixes);
  if (failedFixes.length)
    out.push(
      `**The baselines fetch no CI logs.** ${total((r) => r.failedCheckFixes)} TRIAGE polls (${failedFixes.map((r) => `#${r.pr}: ${r.failedCheckFixes}`).join(", ")}) ended with a failed check. pr-shepherd's measured output includes the failure context it printed, but the replay gives gh and MCP no \`gh run view --log-failed\` or \`get_job_logs\` call: the data holds no real log sizes, and borrowing the scenarios' fixture log would replay another PR's log. This leaves the baselines cheaper than they would be.`,
      "",
    );
  out.push(
    "| PR | rounds | polls (ticks) | TRIAGE | applies | threads | cost: pr-shepherd / gh / MCP | turns: pr-shepherd / gh / MCP | GraphQL points: pr-shepherd / gh / MCP | REST core: pr-shepherd / gh / MCP |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  );
  const trio = (r, k) => `${num(r.shepherd[k])} / ${num(r.gh[k])} / ${num(r.mcp[k])}`;
  for (const r of rows)
    out.push(
      `| #${r.pr} | ${r.rounds} | ${r.polls} (${r.ticks}) | ${r.triage} | ${r.applies} | ${r.threads} | ${trio(r.modeled, "ite")} | ${trio(r.modeled, "turns")} | ${trio(r.modeled, "graphqlPoints")} | ${trio(r.modeled, "restCore")} |`,
    );
  out.push(
    `| **all** | ${total((r) => r.rounds)} | ${total((r) => r.polls)} (${total((r) => r.ticks)}) | ${total((r) => r.triage)} | ${total((r) => r.applies)} | ${total((r) => r.threads)} | ${trio(T, "ite")} | ${trio(T, "turns")} | ${trio(T, "graphqlPoints")} | ${trio(T, "restCore")} |`,
    "",
  );
  out.push(
    `Modeled cost of pr-shepherd vs. gh: ${pct(T.shepherd.ite, T.gh.ite)}; vs. MCP: ${pct(T.shepherd.ite, T.mcp.ite)}. Tool tokens: ${pct(T.shepherd.toolTokens, T.gh.toolTokens)} / ${pct(T.shepherd.toolTokens, T.mcp.toolTokens)}.`,
    "",
  );
  const losses = realSessionLosses(rows);
  if (losses.length) {
    out.push(
      "Where modeled pr-shepherd costs more on a real PR. These are not gated: `--check` gates the synthetic sessions, where the same metrics are already gated.",
      "",
    );
    for (const l of losses)
      out.push(
        `- #${l.where.slice(5)} ${l.metric} vs. ${l.baseline === "gh" ? "gh" : "MCP"}: ${num(l.ours)} vs. ${num(l.theirs)} (#${ISSUE_FOR[l.metric]})`,
      );
    out.push("");
  }
  const m = measuredCharsPerToken(data);
  const cptRows = realSessions(data, {
    shepherd: m.shepherd,
    gh: m.baseline,
    mcp: m.baseline,
  }).rows;
  const C = (a, k) => cptRows.reduce((s, r) => s + r.modeled[a][k], 0);
  const baseKeys = new Set(losses.map((l) => `${l.where} ${l.metric} ${l.baseline}`));
  const flips = realSessionLosses(cptRows).filter(
    (l) =>
      (l.metric === "ite" || l.metric === "toolTokens") &&
      !baseKeys.has(`${l.where} ${l.metric} ${l.baseline}`),
  );
  out.push(
    `At the measured characters per token (pr-shepherd ${m.shepherd}, gh and MCP ${m.baseline}; MCP's is unmeasured), modeled cost vs. gh: ${pct(C("shepherd", "ite"), C("gh", "ite"))}; vs. MCP: ${pct(C("shepherd", "ite"), C("mcp", "ite"))}. Tool tokens: ${pct(C("shepherd", "toolTokens"), C("gh", "toolTokens"))} / ${pct(C("shepherd", "toolTokens"), C("mcp", "toolTokens"))}. ${flips.length ? `Verdicts that flip to a loss: ${flips.map((l) => `#${l.where.slice(5)} ${l.metric} vs. ${l.baseline === "gh" ? "gh" : "MCP"} (${num(l.ours)} vs. ${num(l.theirs)})`).join(", ")}.` : "No PR's verdict flips."}`,
    "",
  );

  out.push("### Calibration: measured vs. modeled pr-shepherd", "");
  const sh = rows.map((r) => r.measured.shepherd).filter(Boolean);
  const mTok = sh.reduce((s, b) => s + b.resultTokens, 0);
  const mChars = sh.reduce((s, b) => s + b.measuredChars, 0);
  const api = rows.reduce(
    (t, r) => ({
      cost: t.cost + r.measured.api.graphqlCost,
      mut: t.mut + r.measured.api.graphqlMutations,
      rest: t.rest + r.measured.api.restRequests,
      noCost: t.noCost + r.measured.api.graphqlNoCost,
    }),
    { cost: 0, mut: 0, rest: 0, noCost: 0 },
  );
  out.push(
    `- **Characters per token.** A result's tokens are the next request's prompt growth, less the calling request's output. ${cpt.noThinking ? `Fitted on the ${cpt.noThinking.samples} clean results (one result between two requests, nothing else) whose request had no thinking block: ${cpt.noThinking.charsPerToken} characters per token plus ${cpt.noThinking.intercept} tokens per result (R² ${cpt.noThinking.r2}); per result of 2,000+ characters, median ${cpt.noThinking.perSample.p50}, 10th–90th percentile ${cpt.noThinking.perSample.p10}–${cpt.noThinking.perSample.p90}.` : "Clean results whose request had no thinking block: too few clean samples."} pr-shepherd's own output alone: ${cpt.shepherd ? `${cpt.shepherd.charsPerToken} (${cpt.shepherd.samples} results, R² ${cpt.shepherd.r2})` : "too few clean samples"}. With thinking requests included the fit degrades (${cpt.all ? `${cpt.all.samples} results, ${cpt.all.charsPerToken}, R² ${cpt.all.r2}` : "too few clean samples"}): thinking counts as output but leaves the next prompt. The model assumes ${MODEL.charsPerToken} for every arm and \`fixtures/calibrate\` 4.00, so both undercount real tokens. No session used GitHub MCP, so MCP's JSON ratio is unmeasured.`,
    `- **Context tokens.** The pr-shepherd and PR-state results whose size the next request's prompt growth pins down (${num(mChars)} characters) measured, per-result wrapper included, ${num(mTok)} tokens; the model's ${MODEL.charsPerToken} characters per token gives ${num(mChars / MODEL.charsPerToken)}.`,
    `- **Rate limit.** The debug logs record every request: pr-shepherd spent ${num(api.cost)} GraphQL points on queries${api.noCost ? ` (a lower bound: ${num(api.noCost)} ${api.noCost === 1 ? "query" : "queries"} logged no cost)` : ""}, ${num(api.mut)} mutation requests (GitHub reports no cost for these; at 1 point each the total is ${num(api.cost + api.mut)}) and ${num(api.rest)} REST requests. The model charges ${num(T.shepherd.graphqlPoints)} points and ${num(T.shepherd.restCore)} REST requests for the same timeline (GraphQL transport, which every session used). The model's REST requests are one mergeability refresh per READY or ready-delay CANCEL poll, the rate measured there; the measured remainder falls on other polls (mostly TRIAGE), which the model does not charge. No poll recorded \`apiUsage\` (none ran with \`--verbose\`), so these come from the per-request log entries.`,
    `- **Turns.** The agents spent ${num(sh.reduce((s, b) => s + b.turns, 0))} turns on pr-shepherd calls and reads of their output; the model counts ${num(T.shepherd.turns)}, one per invocation.`,
    "",
  );

  out.push(...graphqlBreakdown(data), "");

  out.push("### Where the real tokens went", "");
  const b = data.buckets.agents;
  const allIte = Object.values(b).reduce((s, x) => s + x.ite, 0);
  const row = (name, x) =>
    `| ${name} | ${num(x?.ite ?? 0)} | ${Math.round(((x?.ite ?? 0) / allIte) * 100)}% | ${num(x?.turns ?? 0)} | ${num(x?.resultTokens ?? 0)} |`;
  out.push(
    `Measured on the ${data.sources.transcripts - 1} agent transcripts that shepherded a PR, from each one's first poll. A request's spend goes to the calls it emitted. Real spend weighs Opus usage like the model: cache reads ×${MODEL.cacheReadMultiplier}, cache writes ×${MODEL.cacheWriteMultiplier}, output ×${MODEL.outputMultiplier}.`,
    "",
    "| bucket | spend (ITE) | share | turns | result tokens |",
    "| --- | --- | --- | --- | --- |",
    row("pr-shepherd and PR state", b.shepherd),
    row("code, tests, commits", b.common),
    row("environment overhead", b.overhead),
    "",
  );
  const c = data.buckets.coordinator;
  out.push(
    `The coordinating session spent ${num(c.shepherd?.ite ?? 0)} on pr-shepherd for these PRs, ${num(c.overhead?.ite ?? 0)} on environment overhead and ${num(c.coordination?.ite ?? 0)} on everything else. The sessions ran on Opus; the eval target is Sonnet 5.5 at low effort. Per-output token counts carry over; turns and call counts are model behavior.`,
    "",
  );
  return out;
}

// --- CLI -------------------------------------------------------------------------------

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  if (process.argv.includes("--extract")) {
    const data = extract({
      transcripts: arg("transcripts"),
      logs: arg("logs"),
      prdata: arg("prdata"),
      prs: arg("prs").split(",").map(Number),
      until: arg("until"),
      exclude: (arg("exclude") ?? "").split(",").filter(Boolean),
    });
    writeFileSync(join(DATA_DIR, REAL_SESSIONS_FILE), `${JSON.stringify(data, null, 2)}\n`);
  } else {
    const { rows, data } = realSessions();
    if (process.argv.includes("--json"))
      console.log(
        JSON.stringify(
          {
            rows,
            charsPerToken: data.charsPerToken,
            buckets: data.buckets,
            sources: data.sources,
          },
          null,
          2,
        ),
      );
    else console.log(realSessionsSection({ rows, data }).join("\n"));
  }
}
