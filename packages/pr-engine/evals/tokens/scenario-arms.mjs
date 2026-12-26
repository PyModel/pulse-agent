import { readFileSync } from "node:fs";
import { join } from "node:path";
import { formatMutateResult } from "../../src/cli/mutate-formatter.mts";
import {
  CCR_REQUESTS_PER_PR,
  CCR_WRITE_CORE,
  BACKGROUND_ACK,
  NO_API,
  REPO_ROOT,
  callApi,
  SHEPHERD_TICK_API,
  HEAD_SHA_READ,
  applyReviewGraphqlReads,
  ghThreadsCmd,
  ghViewCmd,
  gql,
  rest,
  SHEPHERD_RECEIPT_TICK_API,
  annotationBatchApi,
  SHEPHERD_WAIT_TICK_API_REST,
  SHEPHERD_WAIT_TICK_API_CLOUD,
  CI_SETTLE_CHANGED_READS,
  ghPrView,
  ghThreads,
  mcpCheckRuns,
  mcpComments,
  mcpGet,
  mcpReviewThreads,
  mcpReviews,
} from "./lib.mjs";

export const PR = "https://github.com/owner/repo/pull/42";
// The skill passes a qualified PR as quoted `'owner/repo#N'` (SKILL.md), like gh's `42 -R owner/repo`.
const SHEPHERD_CMD = `pulse engine 'owner/repo#42' --until-terminal`;
// How long one CI run takes, and how often a baseline agent re-checks it.
export const CI_MINUTES = 6;
// --- arms -------------------------------------------------------------------

/**
 * Event arm (informational; README.md "Event arm"). After a push the wait's
 * pull detector sees the new head (a 200), and mergeability, which GitHub
 * computes asynchronously, needs one follow-up pull read (another 200).
 */
export const PUSH_DETECTORS = 2;

/**
 * The event arm's calls for one step, derived from the shepherd arm's. Every
 * non-setup scenario returns an `event` spec from `arms()`:
 *
 * - `wake`: "change" (a detector saw a relevant change), "timer" (`nextCheck`,
 *   such as an elapsed ready delay) or "none" (the step happens inside a wait
 *   without waking the agent, like the poll arm's own in-process ticks).
 * - `detectors`: detector 200s spent during the wait that ends in this step,
 *   including the agent's own echoes (a reply changes review comments). Each
 *   is one REST core request; every other detector read is a free 304.
 * - `tail`: what a `continues` tail spends instead (`api`, and `apiProxy` for
 *   the hosted-proxy row). Its stderr is dropped: the wait prints nothing
 *   until it wakes.
 * - `out`: the wake's output, when it differs from the poll's.
 *
 * A wake replaces the step's first tick with two calls: starting `wait` in the
 * background, whose acknowledgement the agent reads in a request of its own,
 * and the notification that carries the tick's output and spends its full
 * snapshot. Later calls move one phase on. Calls the agent runs itself keep
 * their cost; under the hypothetical proxy every pr-shepherd snapshot read is
 * the proxy's, so only the agent's mutations and own reads count.
 */
export function eventArm(arms) {
  const e = arms.event;
  if (!e) throw new Error("scenario needs an event spec for the event arm");
  const isTick = (c) => !c.continues && /^(?:pulse engine|pr-shepherd) (?!apply )/.test(c.cmd);
  const wakeTick = e.wake === "none" ? null : arms.shepherd.find((c) => isTick(c) && c.phase === 1);
  if (e.wake !== "none" && !wakeTick) throw new Error("event wake needs a phase-1 tick");
  if (e.detectors && !wakeTick) throw new Error("detectors without a wake go in the tail's api");
  const calls = [];
  for (const c of arms.shepherd) {
    if (c.continues) {
      if (!e.tail) throw new Error("a continues tail needs event.tail");
      calls.push({ ...c, out: "", api: e.tail.api, apiProxy: e.tail.apiProxy ?? NO_API });
    } else if (c === wakeTick) {
      calls.push(
        {
          phase: 1,
          via: "bash",
          cmd: c.cmd
            .replace(/^(?:pulse engine|pr-shepherd) /, "$&wait ")
            .replace(" --until-terminal", ""),
          out: BACKGROUND_ACK,
          api: rest(e.detectors ?? 0),
          apiProxy: NO_API,
        },
        {
          phase: 2,
          via: "bash",
          notification: true,
          cmd: "",
          out: e.out ?? c.out,
          api: callApi(c),
          apiProxy: NO_API,
        },
      );
    } else {
      calls.push({
        ...c,
        phase: c.phase + (wakeTick ? 1 : 0),
        ...(isTick(c) && { apiProxy: NO_API }),
      });
    }
  }
  return calls;
}

/**
 * A poll tick. No modeled change ends a detector-eligible GraphQL wait (lib.mjs
 * GRAPHQL_DETECTOR_SEED): before each review, thread, base push or merge the PR
 * is green and READY, which the detectors skip, and `ci-wait` has checks
 * running. So every change tick is a plain `BatchPr` read.
 */
export const shepherdTick = (out, phase = 1) => ({ phase, via: "bash", cmd: SHEPHERD_CMD, out });

/** A later tick of fixture 155, recorded by test-cases/review-output-cap.test.mts. */
export const followUpTick = (n) =>
  readFileSync(
    join(REPO_ROOT, "test-cases", "snapshots", "review-output-cap-follow-up", `tick${n}.text.md`),
    "utf8",
  ).trimEnd();

/**
 * REST requests `readRestFeedback` spends on a reply's transcript read on
 * standard REST: pull comments, issue comments, reviews and /user. The cloud
 * also reads `/ccr/review_threads`, which is unmetered (`CCR_REQUESTS_PER_PR`).
 */
const REST_TRANSCRIPT_READ = 4;
/** A standard REST reply: `/user`, one pull-comments page, then the POST. */
const REST_REPLY_REQUESTS = 3;
const CLOUD_TRANSCRIPT_READ = REST_TRANSCRIPT_READ + CCR_REQUESTS_PER_PR;

/**
 * A tick that renders a failing job's log excerpt also lists the run's jobs
 * and reads the job log (`fetchJobs`, `fetchJobLogExcerpt`). Those are REST
 * calls on either transport, so they add to the tick's base cost. The failed
 * job is one annotated check run (the recorded job carries a "Process
 * completed with exit code 1." annotation). That single annotation comes from
 * `BatchPr`'s probe page at no GraphQL cost; REST reads it separately.
 */
const ACTIONS_LOG_REST = 2;
/** `CI_SETTLE_CHANGED_READS` less the pull, whose draft `mergeable_state` does not move. */
export const DRAFT_CI_SETTLE_CHANGED_READS = CI_SETTLE_CHANGED_READS - 1;
const FAILING_CHECK_ANNOTATIONS = annotationBatchApi(1, 1);
/**
 * On REST this is the warm tick on which CI settles, the one `ci-wait`
 * returns: its polls already paid the cold read after the push, so only the
 * reads CI moves re-charge, as on `mark-ready`. The job list, the job log and
 * the new check run's annotations are fresh URLs and stay charged.
 */
export const FAILING_CHECK_TICK_API = {
  api: {
    graphqlPoints: SHEPHERD_TICK_API.graphqlPoints + FAILING_CHECK_ANNOTATIONS.graphqlPoints,
    restCore: SHEPHERD_TICK_API.restCore + ACTIONS_LOG_REST,
  },
  apiRest: rest(CI_SETTLE_CHANGED_READS + ACTIONS_LOG_REST + FAILING_CHECK_ANNOTATIONS.restCore),
  apiCloud: rest(
    CI_SETTLE_CHANGED_READS +
      SHEPHERD_WAIT_TICK_API_CLOUD.restCore +
      ACTIONS_LOG_REST +
      FAILING_CHECK_ANNOTATIONS.restCore,
  ),
};

/**
 * The tick after an elapsed ready delay selects the READY-receipt sibling
 * (`SHEPHERD_RECEIPT_TICK_API`). REST reads the same snapshot, warm from the
 * countdown's earlier READY tick on an unchanged PR, so every read and the
 * READY refresh answer 304 (src/commands/apply-merge-warm-cost.test.mts;
 * cloud: plus the unmetered `ccr/review_threads` read).
 */
export const receiptTick = (out) => ({
  ...shepherdTick(out),
  api: SHEPHERD_RECEIPT_TICK_API,
  apiRest: SHEPHERD_WAIT_TICK_API_REST,
  apiCloud: SHEPHERD_WAIT_TICK_API_CLOUD,
});

/**
 * On the REST transport the output prints `pulse engine apply merge … --transport rest` instead
 * of `gh pr merge` (`buildMergeCommandPlan` in src/commands/iterate/merge-plan.mts): a pull read,
 * the stack-membership read and one `PUT …/merge-async`, and no GraphQL, for a direct merge and
 * an enqueue alike. The two reads are conditional in the PR's ETag cache, which the tick that
 * printed the command just filled, so they answer 304 and only the write is charged
 * (src/commands/apply-merge-warm-cost.test.mts; 3 on a cold cache,
 * src/commands/apply-merge-cost.test.mts). The model keeps one output text for every transport,
 * so only the cost changes.
 */
export const APPLY_MERGE_REST = 1;
export const shepherdMerge = (cmd, out) => ({
  phase: 2,
  via: "bash",
  cmd,
  out,
  apiRest: rest(APPLY_MERGE_REST),
  apiCloud: rest(APPLY_MERGE_REST),
});

/**
 * Run the printed `apply review` command and read its output. Only `$CHANGE_MESSAGE` needs
 * filling; `--require-sha HEAD` runs as printed.
 */
export function shepherdApply(text, result, phase = 2) {
  const cmd = text.match(/`(pulse engine apply review [^`]+)`/)?.[1];
  if (!cmd) throw new Error("snapshot has no apply review command");
  const filled = cmd.replace("$CHANGE_MESSAGE", "Renamed the variable as requested.");
  // Every printed command carries --require-sha. GraphQL reads follow
  // `applyReviewGraphqlReads` (lib.mjs): with 1 to 20 replies, one
  // `ApplyReviewPreflight` read confirms the head SHA and carries the
  // transcripts and the first chunk's recovery evidence, and each later chunk
  // that carries replies reads its own; without replies, `waitForSha` reads
  // `GetPrHeadSha`. Then one request per chunk of 10 mutations
  // (src/comments/resolve.mts). REST first reads the head SHA (one
  // pull read), then, with
  // replies, the transcript read (`REST_TRANSCRIPT_READ`), then per reply the
  // `/user` and pull-comments reads that make a lost response recoverable plus
  // the POST (`REST_REPLY_REQUESTS`, src/comments/rest-reply.mts). The
  // thread-root lookup reads only the local identity cache. A resolve has no
  // standard REST route, so REST mode skips it (docs/graphql-usage.md,
  // docs/escalations.md). Cloud REST's transcript read adds the unmetered
  // `/ccr/review_threads`, and it resolves each thread with one CCR POST
  // (src/comments/rest-review-mutations.mts), which is unmetered (`CCR_WRITE_CORE`).
  const replies = result.repliedThreads?.length ?? 0;
  const resolves = result.resolvedThreads?.length ?? 0;
  const mutations = replies + resolves;
  return {
    phase,
    via: "bash",
    cmd: filled,
    out: formatMutateResult({ errors: [], ...result }),
    api: gql(applyReviewGraphqlReads({ replies, requireSha: true }) + Math.ceil(mutations / 10)),
    apiRest: rest(
      HEAD_SHA_READ + (replies ? REST_TRANSCRIPT_READ : 0) + replies * REST_REPLY_REQUESTS,
    ),
    apiCloud: rest(
      HEAD_SHA_READ +
        (replies ? CLOUD_TRANSCRIPT_READ : 0) +
        replies * REST_REPLY_REQUESTS +
        resolves * CCR_WRITE_CORE,
    ),
  };
}

/** Everything a baseline must read to decide what a tick needs. */
export const ghObserve = (state, phase = 1) => [
  {
    phase,
    via: "bash",
    cmd: ghViewCmd(state),
    out: ghPrView(state),
  },
  {
    phase,
    via: "bash",
    cmd: ghThreadsCmd(state),
    out: ghThreads(state),
  },
];

export const mcpCall = (phase, tool, args, out, repo = "owner/repo") => {
  const [owner, name] = repo.split("/");
  return {
    phase,
    via: "mcp",
    cmd: `${tool} ${JSON.stringify({ owner, repo: name, ...args })}`,
    out,
  };
};

export const mcpObserve = (state, phase = 1) => [
  mcpCall(
    phase,
    "pull_request_read",
    { method: "get", pullNumber: state.number },
    mcpGet(state),
    state.repo,
  ),
  mcpCall(
    phase,
    "pull_request_read",
    { method: "get_check_runs", pullNumber: state.number },
    mcpCheckRuns(state),
    state.repo,
  ),
  mcpCall(
    phase,
    "pull_request_read",
    { method: "get_review_comments", pullNumber: state.number },
    mcpReviewThreads(state),
    state.repo,
  ),
  mcpCall(
    phase,
    "pull_request_read",
    { method: "get_reviews", pullNumber: state.number },
    mcpReviews(state),
    state.repo,
  ),
  mcpCall(
    phase,
    "pull_request_read",
    { method: "get_comments", pullNumber: state.number },
    mcpComments(state),
    state.repo,
  ),
];

// A REST reply echoes the full review-comment object back; `--silent` drops it.
export const ghReply = (commentId, phase = 2) => ({
  phase,
  via: "bash",
  cmd: `gh api --silent -X POST repos/owner/repo/pulls/42/comments/${commentId}/replies -f body='Renamed the variable as requested.'`,
  out: "",
});

// github-mcp-server answers a reply with a MinimalResponse.
export const mcpReply = (commentId, phase = 2) =>
  mcpCall(
    phase,
    "add_reply_to_pull_request_comment",
    { pullNumber: 42, commentId, body: "Renamed the variable as requested." },
    JSON.stringify({ id: "4179115943", url: `${PR}#discussion_r4179115943` }),
  );

// A GraphQL resolve answers with the thread state only.
export const ghResolve = (threadId, phase = 2) => ({
  phase,
  via: "bash",
  cmd: `gh api graphql -f query='mutation { resolveReviewThread(input: {threadId: "${threadId}"}) { thread { isResolved } } }'`,
  out: JSON.stringify({ data: { resolveReviewThread: { thread: { isResolved: true } } } }),
});

export const mcpResolve = (threadId, phase = 2) =>
  mcpCall(
    phase,
    "resolve_review_thread",
    { threadID: threadId },
    "review thread resolved successfully",
  );

// Guarded like shepherd's `--match-head-commit`: refuse a head the agent did not see.
export const mcpMerge = (pullNumber, sha, { phase = 2, method = "merge", repo } = {}) =>
  mcpCall(
    phase,
    "merge_pull_request",
    { pullNumber, merge_method: method, expectedHeadSha: sha },
    JSON.stringify({ sha, merged: true, message: "Pull Request successfully merged" }),
    repo,
  );
