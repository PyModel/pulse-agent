// Token-cost scenarios. Each scenario is one step of a PR's or a stack's life,
// played three ways over identical GitHub content:
//
//   shepherd  the pr-shepherd skill: one CLI call per tick, plus the printed
//             `apply review` command when the output generates one
//   gh        a competent agent with the gh CLI and no plugin
//   mcp       a competent agent with the GitHub MCP server and no plugin
//
// The content comes from a test-cases fixture, so the shepherd arm's output is
// the fixture's CI-checked snapshot, byte for byte. The baselines' payloads are
// rendered from that same fixture with real response shapes (see lib.mjs).
//
// `session` groups scenarios into a typical PR session or a typical stack
// session, and `weight` is how many times the step happens in one. The
// weighted sum is the session total. The weights are assumptions, stated in
// README.md, not measurements.
//
// What no arm counts: the agent's own code edits, commits and pushes, and its
// reasoning. Those are the same work whichever tool fetches the state.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWithExecutionCwd } from "../../src/execution-context.mts";
import { buildLogExcerpt } from "../../src/checks/log-excerpt.mts";
import {
  CCR_WRITE_CORE,
  NO_API,
  REPO_ROOT,
  SHEPHERD_TICK_API,
  SHEPHERD_TICK_API_REST,
  READY_MERGEABILITY_REST,
  readyMergeabilityRest,
  readyTick,
  SHEPHERD_TICK_API_CLOUD,
  fixtureCommentId,
  fixtureInput,
  fixtureState,
  gql,
  rest,
  annotationBatchApi,
  SHEPHERD_WAIT_TICK_API_REST,
  SHEPHERD_WAIT_TICK_API_CLOUD,
  CI_POLL_CHANGED_READS,
  CONFLICT_CHANGED_READS,
  ghAnnotations,
  ghFailingCheckRuns,
  ghLogFailed,
  ghPrChecks,
  mcpCheckRuns,
  mcpGet,
  mcpJobLogs,
  readData,
  readJson,
  snapshot,
  tail,
  inputTokens,
  outTokens,
  withHistory,
} from "./lib.mjs";
import {
  PR,
  CI_MINUTES,
  PUSH_DETECTORS,
  shepherdTick,
  followUpTick,
  DRAFT_CI_SETTLE_CHANGED_READS,
  FAILING_CHECK_TICK_API,
  receiptTick,
  shepherdMerge,
  shepherdApply,
  ghObserve,
  mcpCall,
  mcpObserve,
  ghReply,
  mcpReply,
  ghResolve,
  mcpResolve,
  mcpMerge,
} from "./scenario-arms.mjs";
import { STACK_SCENARIOS } from "./stack-scenarios.mjs";

export { eventArm } from "./scenario-arms.mjs";

const HISTORY = readJson("history-pr505.json");
const BASELINE_POLL_MINUTES = 1;
// `gh pr checks --watch` refreshes every 10s unless `--interval` is set. Of
// 599 `--watch` calls in the maintainer's agent transcripts (2026-11-15), 17 set it.
export const GH_WATCH_SECONDS = 10;

// --- the real CI failure ----------------------------------------------------

/**
 * buildLogExcerpt applies `checks.ignore-log-lines` from the nearest
 * .pr-shepherdrc.yml and the one in $HOME. Run it from an empty directory that
 * is also $HOME, so a developer's own config cannot change the report.
 */
function excerptWithDefaultConfig(log) {
  const dir = mkdtempSync(join(tmpdir(), "pr-shepherd-tokens-"));
  const home = process.env.HOME;
  process.env.HOME = dir;
  try {
    return runWithExecutionCwd(dir, () => buildLogExcerpt(log));
  } finally {
    process.env.HOME = home;
    rmSync(dir, { recursive: true, force: true });
  }
}

const JOB_ID = 110714612462;
const JOB_LOG = readData(`job-${JOB_ID}.txt`);
const { runId: RUN_ID, name: JOB_NAME } = readJson(`job-${JOB_ID}.steps.json`);
const FAILED_STEP = "Run npm run test:coverage";

// Snapshot 92's fixture names its own run and job. Both arms see the recorded
// job's IDs instead, so every command targets the run the log came from.
const FIXTURE_RUN_ID = "34906500059";
const FIXTURE_JOB_ID = "104190467372";
const withRecordedIds = (text) =>
  text.replaceAll(FIXTURE_RUN_ID, String(RUN_ID)).replaceAll(FIXTURE_JOB_ID, String(JOB_ID));

function failingCheckState() {
  const state = fixtureState("92-triage-failing-check-first-failed-step");
  return {
    ...state,
    checks: state.checks.map((c) => ({
      ...c,
      runId: withRecordedIds(c.runId),
      detailsUrl: withRecordedIds(c.detailsUrl),
    })),
  };
}

/**
 * Snapshot 92 renders a fixture's two-line log excerpt. Swap in the excerpt
 * pr-shepherd's own log-excerpt code builds from the real job log, rendered
 * the way the iterate formatter renders every excerpt line.
 */
function failingCheckOutput() {
  const text = snapshot("92-triage-failing-check-first-failed-step");
  const fixtureExcerpt = [
    "  > Check benchmark results",
    "  > Benchmark build or execution failed.",
    "  > ##[error]Process completed with exit code 1.",
  ].join("\n");
  if (!text.includes(fixtureExcerpt)) throw new Error("snapshot 92 excerpt moved");
  return withRecordedIds(text.replace(fixtureExcerpt, renderedExcerpt()));
}

/** The failed-step excerpt a live tick prints for the recorded job's log. */
function renderedExcerpt() {
  const real = excerptWithDefaultConfig(JOB_LOG);
  return [`  > ${FAILED_STEP}`, ...real.split("\n").map((l) => `  > ${l}`)].join("\n");
}

const GH_LOG_FAILED = ghLogFailed(
  JOB_LOG,
  JOB_NAME,
  FAILED_STEP,
  /##\[group\]Run npm run test:coverage/,
  /##\[group\]Run codecov\//,
);

/** `gh run view --log-failed`, tailed: the failure summary ends the step. */
const ghLogCall = (phase) => ({
  phase,
  via: "bash",
  cmd: `gh run view ${RUN_ID} --log-failed -R owner/repo | tail -n 200`,
  out: tail(GH_LOG_FAILED, 200),
});

/**
 * get_job_logs' default 500-line tail of this log is all Codecov upload and
 * post-job steps. The first FAIL line sits 852 lines from the end, so the
 * agent asks again for a 1000-line tail of the failed job. That result is over
 * the host's MCP cap, so it comes back as an error, and a 900-line retry fits.
 */
const mcpLogCalls = (phase) => [
  mcpCall(
    phase,
    "get_job_logs",
    { run_id: RUN_ID, failed_only: true, return_content: true },
    mcpJobLogs(JOB_LOG, RUN_ID, JOB_ID, JOB_NAME),
  ),
  mcpCall(
    phase + 1,
    "get_job_logs",
    { job_id: JOB_ID, return_content: true, tail_lines: 1000 },
    mcpJobLogs(JOB_LOG, RUN_ID, JOB_ID, JOB_NAME, 1000),
  ),
  mcpCall(
    phase + 2,
    "get_job_logs",
    { job_id: JOB_ID, return_content: true, tail_lines: 900 },
    mcpJobLogs(JOB_LOG, RUN_ID, JOB_ID, JOB_NAME, 900),
  ),
];

// --- scenarios --------------------------------------------------------------

const SKILL_DIR = join(REPO_ROOT, "plugins", "pr-shepherd", "skills", "pr-shepherd");
const readSkill = (p) => readFileSync(join(SKILL_DIR, p), "utf8");

// SKILL.md names each playbook's file after it: "Name" is `references/<name-in-kebab-case>.md`.
const PLAYBOOK_FILES = Object.fromEntries(
  readdirSync(join(SKILL_DIR, "references"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => [
      readSkill(join("references", f))
        .match(/^# (.+)$/m)[1]
        .trim(),
      join("references", f),
    ]),
);

/**
 * One-time costs per session, loaded lazily in scenario order, as an agent
 * would: the skill up front; each playbook when a shepherd output first names
 * it; each GitHub MCP tool's schema (via ToolSearch) when the MCP arm first
 * calls it. gh needs nothing.
 *
 * Each load is its own turn, returned in `loads` with a `share`: the chance
 * the triggering scenario happens in a session (its weight, capped at 1). A
 * load that only an optional step triggers is charged, and carried, at that
 * step's share.
 *
 * `carry` gives, per scenario, the expected tokens each arm has in context
 * from loads: a playbook only after the output that names it (so from the
 * next scenario on), a tool schema from the call that needs it.
 *
 * `exclude` holds scenario IDs a comparison leaves out: their loads are not
 * charged or carried.
 */
function setupScenario({ id, session }) {
  return {
    id,
    session,
    setup: true,
    weight: 1,
    title: "One-time setup",
    arms(exclude = new Set()) {
      const schemas = readJson("mcp-tool-schemas.json").tools;
      const schema = (t) => {
        if (!schemas[t]) throw new Error(`no recorded schema for ${t}; add it to MCP_TOOLS_USED`);
        return schemas[t];
      };
      // Context holds each load's command and result.
      const size = (calls) => calls.reduce((t, c) => t + inputTokens(c.cmd) + outTokens(c), 0);
      const skill = [
        {
          phase: 1,
          via: "bash",
          cmd: 'Skill {"skill":"pr-shepherd:pr-shepherd"}',
          out: readSkill("SKILL.md"),
        },
      ];
      const loads = [];
      // Expected share already loaded, per playbook or tool. Optional steps
      // that need the same item are alternatives, so their shares add up to
      // at most 1, and each use tops the expected load up to that.
      const loaded = new Map();
      const topUp = (key, share) => {
        const before = loaded.get(key) ?? 0;
        const after = Math.min(1, before + share);
        loaded.set(key, after);
        return after - before;
      };
      let shepherdTokens = size(skill);
      let mcpTokens = 0;
      const carry = {};
      for (const s of SCENARIOS.filter(
        (x) => x.session === session && !x.setup && !exclude.has(x.id),
      )) {
        const arms = s.arms();
        const share = Math.min(1, s.weight);
        const before = shepherdTokens;
        const text = arms.shepherd.map((c) => c.out).join("\n");
        // A scenario whose skill text, not its output, sends the agent to a
        // playbook (a step the skill runs without a CLI call) lists it in
        // `skillTriggers`. It is loaded like a named one and must exist.
        const triggers = s.skillTriggers ?? [];
        for (const n of triggers)
          if (!PLAYBOOK_FILES[n]) throw new Error(`skillTriggers: unknown playbook "${n}"`);
        const named = [
          ...new Set([...text.matchAll(/Playbook: "([^"]+)"/g)].map((m) => m[1]).concat(triggers)),
        ];
        const freshBooks = named
          .sort()
          .map((n) => [n, topUp(`playbook:${n}`, share)])
          .filter(([, delta]) => delta > 0);
        // One turn of parallel Reads loads every playbook the step newly names.
        for (const delta of [...new Set(freshBooks.map(([, d]) => d))]) {
          const reads = freshBooks
            .filter(([, d]) => d === delta)
            .map(([name]) => ({
              phase: 1,
              via: "bash",
              cmd: `Read ${PLAYBOOK_FILES[name]}`,
              out: readSkill(PLAYBOOK_FILES[name]),
            }));
          loads.push({ arm: "shepherd", share: delta, calls: reads });
          shepherdTokens += delta * size(reads);
        }
        const used = arms.mcp.filter((c) => c.via === "mcp").map((c) => c.cmd.split(" ")[0]);
        const fresh = [...new Set(used)]
          .sort()
          .map((t) => [t, topUp(`tool:${t}`, share)])
          .filter(([, delta]) => delta > 0);
        // One ToolSearch per step loads every schema the step newly needs.
        for (const delta of [...new Set(fresh.map(([, d]) => d))]) {
          const names = fresh.filter(([, d]) => d === delta).map(([t]) => t);
          const search = [
            {
              phase: 1,
              via: "mcp",
              cmd: `ToolSearch {"query":"select:${names.join(",")}"}`,
              out: names.map(schema).join("\n"),
              schema: true,
            },
          ];
          loads.push({ arm: "mcp", share: delta, calls: search });
          mcpTokens += delta * size(search);
        }
        carry[s.id] = { shepherd: before, gh: 0, mcp: mcpTokens };
      }
      const playbooks = [...loaded.keys()]
        .filter((k) => k.startsWith("playbook:"))
        .map((k) => k.slice(9));
      const tools = [...loaded.keys()].filter((k) => k.startsWith("tool:")).map((k) => k.slice(5));
      return {
        note: `Skill up front, then ${playbooks.join(", ")} playbooks as outputs first name them, for shepherd; ${tools.sort().join(", ")} schemas as MCP first calls them; nothing for gh. A load that only optional steps trigger counts at their combined weight, capped at 1.`,
        shepherd: skill,
        gh: [],
        mcp: [],
        loads,
        carry,
      };
    },
  };
}

const PR_SCENARIOS = [
  setupScenario({ id: "session-setup", session: "pr" }),

  {
    id: "ci-wait",
    weight: 2,
    title: `Wait out one ${CI_MINUTES}-minute CI run`,
    note: `With --until-terminal, shepherd's one call blocks until CI settles and prints a stderr line per poll. gh blocks the same way on \`gh pr checks --watch\`, which reprints the table on each ${GH_WATCH_SECONDS}s refresh (its default; agents rarely pass \`--interval\`). Shepherd's call returns the next scenario's tick, so here it adds only the stderr lines, no call or turn. gh's next read is a separate call. MCP has no watch or sleep, so it re-checks every ${BASELINE_POLL_MINUTES}m with a Bash sleep plus a call.`,
    arms({ ghWatchSeconds = GH_WATCH_SECONDS } = {}) {
      const fixture = "09-wait-in-progress-ci";
      const ghRefreshes = Math.ceil((CI_MINUTES * 60) / ghWatchSeconds);
      const state = fixtureState(fixture);
      const polls = Math.ceil(CI_MINUTES / BASELINE_POLL_MINUTES);
      const settled = {
        ...state,
        checks: state.checks.map((c) => ({ ...c, status: "COMPLETED", conclusion: "FAILURE" })),
      };
      // poll-progress.mts, default (non-quiet, non-verbose) status: one line per WAIT tick.
      // Keep in sync with writeWaitProgress.
      const reason = snapshot(fixture).match(/^WAIT: (.+)$/m)[1];
      const stderr = Array.from(
        { length: polls },
        (_, i) => `[poll tick ${i + 1} / +${i * 60}s] WAIT — ${reason}\n`,
      ).join("");
      return {
        // Each poll is 1 GraphQL point (the cold first tick's BatchPr, then a
        // fingerprint hit on BatchPr's first page). On REST the first poll is
        // a full read and each later one re-charges only the check reads CI
        // changed (every other read is a free 304); cloud also sends the
        // unmetered CCR thread read per poll. The tick this call returns, the next scenario's, is
        // the first changed tick after the wait: a miss continues the same
        // BatchPr request, so it costs the base tick and nothing is charged
        // here for it.
        shepherd: [
          {
            phase: 1,
            via: "bash",
            cmd: "",
            out: stderr,
            continues: true,
            api: gql(polls * SHEPHERD_TICK_API.graphqlPoints),
            apiRest: rest(
              SHEPHERD_TICK_API_REST.restCore +
                (polls - 1) * (SHEPHERD_WAIT_TICK_API_REST.restCore + CI_POLL_CHANGED_READS),
            ),
            apiCloud: rest(
              SHEPHERD_TICK_API_CLOUD.restCore +
                (polls - 1) * (SHEPHERD_WAIT_TICK_API_CLOUD.restCore + CI_POLL_CHANGED_READS),
            ),
          },
        ],
        // No snapshot while CI runs. The new head's check runs are a fresh URL
        // (one initial 200), and the body then changes on every one of the
        // `polls` rounds while jobs start and finish (assumed: one 200 per
        // round). The wait reads each status from the body and wakes only when
        // CI settles, on the last one.
        event: {
          wake: "none",
          tail: { api: rest(PUSH_DETECTORS + 1 + polls), apiProxy: NO_API },
        },
        gh: [
          {
            phase: 1,
            via: "bash",
            // One GraphQL query on start, then one per refresh: the checks
            // settle on the last refresh of the run.
            api: gql(ghRefreshes + 1),
            cmd: `gh pr checks 42 -R owner/repo --watch${ghWatchSeconds === GH_WATCH_SECONDS ? "" : ` --interval ${ghWatchSeconds}`}`,
            // `--watch` returns only once the checks finish: the last refresh is
            // terminal (here the failure \`failing-check\` picks up).
            out: Array.from({ length: ghRefreshes + 1 }, (_, i) =>
              ghPrChecks(i === ghRefreshes ? settled : state),
            ).join("\n"),
          },
        ],
        mcp: Array.from({ length: polls }, (_, i) => [
          { phase: 2 * i + 1, via: "bash", cmd: "sleep 60", out: "" },
          mcpCall(
            2 * i + 2,
            "pull_request_read",
            { method: "get_check_runs", pullNumber: 42 },
            mcpCheckRuns(state),
          ),
        ]).flat(),
      };
    },
  },

  {
    id: "failing-check",
    weight: 1,
    title: "Triage a real failing CI job",
    note: `Real 194 KB log of job ${JOB_ID} (a vitest snapshot failure). gh tails the failed step. MCP's default 500-line tail misses the failure; its 1000-line retry is over the host's 25k-token MCP cap and rejected, so it retries with 900.`,
    arms() {
      const state = failingCheckState();
      return {
        shepherd: [{ ...shepherdTick(failingCheckOutput()), ...FAILING_CHECK_TICK_API }],
        // The check-runs 200 that wakes it is counted in ci-wait.
        event: { wake: "change", detectors: 0 },
        gh: [...ghObserve(state), ghLogCall(2)],
        mcp: [...mcpObserve(state), ...mcpLogCalls(2)],
      };
    },
  },

  {
    id: "bot-review-summary",
    weight: 1,
    title: "First look at a review summary",
    note: "A COMMENTED review body arrives with green CI.",
    arms() {
      const fixture = "22-triage-review-summary-first-look";
      const state = fixtureState(fixture);
      return {
        shepherd: [shepherdTick(snapshot(fixture))],
        // Reviews.
        event: { wake: "change", detectors: 1 },
        gh: ghObserve(state),
        mcp: mcpObserve(state),
      };
    },
  },

  {
    id: "review-thread",
    weight: 1,
    title: "Fix and reply to a review thread",
    note: "Read the thread, then reply after the fix.",
    arms() {
      const fixture = "16-triage-review-thread";
      const state = fixtureState(fixture);
      const text = snapshot(fixture);
      return {
        shepherd: [shepherdTick(text), shepherdApply(text, { repliedThreads: ["PRRT_active"] })],
        // Reviews and review comments, then review comments again for the reply.
        event: { wake: "change", detectors: 3 },
        gh: [...ghObserve(state), ghReply(fixtureCommentId(0))],
        mcp: [...mcpObserve(state), mcpReply(fixtureCommentId(0))],
      };
    },
  },

  {
    id: "review-thread-with-history",
    weight: 1,
    title: "Same thread, after a review round",
    note: "As above, on a PR already carrying #505's real history: three bot reviews, two resolved threads, three bot issue comments.",
    arms() {
      const fixture = "16-triage-review-thread";
      const state = withHistory(fixtureState(fixture), HISTORY);
      const text = snapshot(fixture);
      return {
        shepherd: [shepherdTick(text), shepherdApply(text, { repliedThreads: ["PRRT_active"] })],
        // Reviews and review comments, then review comments again for the reply.
        event: { wake: "change", detectors: 3 },
        gh: [...ghObserve(state), ghReply(fixtureCommentId(0))],
        mcp: [...mcpObserve(state), mcpReply(fixtureCommentId(0))],
      };
    },
  },

  {
    id: "multi-category",
    weight: 0.5,
    title: "Thread, comment, failing check and changes-requested review at once",
    note: "Fixture 54 records no CI log, so its snapshot prints only the step name. Shepherd's output swaps in the failed-step excerpt a live tick prints, built from the real log of `failing-check`, and needs no log fetch. gh and MCP read that log.",
    arms() {
      const fixture = "54-triage-multi-category-threads-comments-checks-changes";
      // The fixture's run 5401 becomes the recorded run, so the log every arm
      // fetches belongs to the failure the output shows.
      const recorded = (t) => t.replace(/\b5401\b/g, String(RUN_ID));
      const raw = fixtureState(fixture);
      const state = {
        ...raw,
        checks: raw.checks.map((c) => ({
          ...c,
          runId: recorded(c.runId),
          detailsUrl: recorded(c.detailsUrl),
        })),
      };
      const bareStep = "  > Run tests";
      const bare = snapshot(fixture);
      if (bare.split(bareStep).length !== 2) throw new Error("snapshot 54 failed step moved");
      const text = recorded(bare.replace(bareStep, renderedExcerpt()));
      return {
        shepherd: [shepherdTick(text), shepherdApply(text, { repliedThreads: ["PRRT_multi"] }, 3)],
        // Reviews, review comments, issue comments and check runs, then review
        // comments again for the reply.
        event: { wake: "change", detectors: 5 },
        gh: [...ghObserve(state), ghLogCall(2), ghReply(fixtureCommentId(0), 3)],
        mcp: [...mcpObserve(state), ...mcpLogCalls(2), mcpReply(fixtureCommentId(0), 5)],
      };
    },
  },

  {
    id: "mark-ready",
    weight: 1,
    title: "Mark a clean draft ready",
    note: "With #505's history. Under --until-terminal the shepherd poll marks the PR ready and keeps polling without returning, so shepherd spends no call here.",
    arms() {
      const fixture = "07-mark-ready-draft-clean";
      const state = withHistory(fixtureState(fixture), HISTORY);
      return {
        // The poll's mark-ready tick costs no call or tokens, but it still spends
        // rate limit: runPoll -> runIterate reads the PR snapshot first. That is
        // the first changed tick after a wait (a fingerprint miss that continues
        // the same BatchPr request; mark-ready refuses a reused fingerprint).
        // markReadyIfAuthorized then
        // sends one GraphQL mutation point. Standard REST has no ready-for-review
        // route, so after its read the tick escalates as transport-unsupported
        // (mark-ready.mts) without another request. Cloud REST marks it ready with
        // one POST to the CCR proxy's ready_for_review route (unmetered,
        // `CCR_WRITE_CORE`), on top of the tick's read. On every transport the READY
        // status re-reads mergeability over REST first (free on REST: the snapshot's
        // pull read just stored it). A draft's pull reports `mergeable_state: "draft"`
        // however its checks end, so on REST the settle tick re-charges the CI reads
        // but not the pull (src/github/rest-wait-tick-cost.test.mts).
        shepherd: [
          {
            phase: 1,
            via: "bash",
            cmd: "",
            out: "",
            continues: true,
            api: {
              graphqlPoints: SHEPHERD_TICK_API.graphqlPoints + 1,
              restCore: READY_MERGEABILITY_REST,
            },
            // On REST this is the warm tick on which CI settles: only the CI reads re-charge.
            apiRest: rest(DRAFT_CI_SETTLE_CHANGED_READS + readyMergeabilityRest("rest")),
            apiCloud: rest(
              DRAFT_CI_SETTLE_CHANGED_READS +
                SHEPHERD_WAIT_TICK_API_CLOUD.restCore +
                CCR_WRITE_CORE +
                readyMergeabilityRest("cloud"),
            ),
          },
        ],
        // The wait's in-process tick marks it ready, as the poll's does: a
        // snapshot with no fingerprint miss, the READY mergeability refresh, the
        // mutation, and the pull's echo. The check-runs 200 that triggers it is
        // counted in ci-wait.
        event: {
          wake: "none",
          tail: {
            api: {
              graphqlPoints: SHEPHERD_TICK_API.graphqlPoints + 1,
              restCore: 1 + READY_MERGEABILITY_REST,
            },
            apiProxy: gql(1),
          },
        },
        // A frugal baseline that just watched CI settle checks only the merge
        // gate before `gh pr ready`; it does not re-read the review history it
        // handled on earlier ticks. That skips any review posted during the
        // wait, which pr-shepherd would surface, so it favors the baselines.
        // A still leaner floor runs `gh pr ready` in the same turn that
        // `--watch` returns, with no gate read; that would put the gated
        // single-PR session at about -27% vs. gh.
        gh: [
          {
            phase: 1,
            via: "bash",
            cmd: "gh pr view 42 -R owner/repo --json state,isDraft,mergeStateStatus,reviewDecision",
            out: JSON.stringify({
              isDraft: state.isDraft,
              mergeStateStatus: state.mergeStateStatus,
              reviewDecision: state.reviewDecision,
              state: state.state,
            }),
          },
          {
            phase: 2,
            via: "bash",
            cmd: "gh pr ready 42 -R owner/repo",
            out: '✓ Pull request owner/repo#42 is marked as "ready for review"\n',
          },
        ],
        mcp: [
          mcpCall(1, "pull_request_read", { method: "get", pullNumber: 42 }, mcpGet(state)),
          mcpCall(
            2,
            "update_pull_request",
            { pullNumber: 42, draft: false },
            JSON.stringify({ id: "4806993654", url: PR }),
          ),
        ],
      };
    },
  },

  {
    id: "merged",
    weight: 1,
    // A state-first baseline stops after reading the state.
    terminal: true,
    title: "Notice the PR merged and stop",
    note: "With #505's history.",
    arms() {
      const fixture = "01-cancel-merged";
      const state = withHistory(fixtureState(fixture), HISTORY);
      return {
        // REST answers a merged PR from its first pull read (rest-terminal-batch.mts;
        // src/github/rest-terminal-batch.test.mts), skipping the cloud CCR read too.
        shepherd: [{ ...shepherdTick(snapshot(fixture)), apiRest: rest(1), apiCloud: rest(1) }],
        // The pull.
        event: { wake: "change", detectors: 1 },
        gh: ghObserve(state),
        mcp: mcpObserve(state),
      };
    },
  },
  {
    id: "bot-threads",
    weight: 1,
    title: "Reply to one human and two bot threads, resolve the bot ones",
    note: "Five mutations. Shepherd batches them into one `apply review`; the baselines issue each one, gh with `gh api --silent`.",
    arms() {
      const fixture = "45-triage-bot-threads-resolve-human-reply";
      const state = fixtureState(fixture);
      const text = snapshot(fixture);
      const threads = ["PRRT_human", "PRRT_bot", "PRRT_bracket_bot"];
      const bots = ["PRRT_bot", "PRRT_bracket_bot"];
      return {
        shepherd: [
          shepherdTick(text),
          shepherdApply(text, { repliedThreads: threads, resolvedThreads: bots }),
        ],
        // Reviews and review comments, then review comments again for the
        // replies. A resolve changes no REST detector.
        event: { wake: "change", detectors: 3 },
        gh: [
          ...ghObserve(state),
          ...threads.map((_, i) => ghReply(fixtureCommentId(i))),
          ...bots.map((id) => ghResolve(id)),
        ],
        mcp: [
          ...mcpObserve(state),
          ...threads.map((_, i) => mcpReply(fixtureCommentId(i))),
          ...bots.map((id) => mcpResolve(id)),
        ],
      };
    },
  },

  {
    id: "large-check-matrix",
    weight: 0.25,
    title: "CI still running in a 122-check matrix",
    note: "111 passing shards, eight running and three queued checks. Shepherd's polling loop prints one stderr WAIT line with passing checks as a summary count and the active list capped at five; gh and MCP read every check run.",
    arms() {
      const fixture = "153-wait-many-in-progress-and-queued-checks";
      const state = fixtureState(fixture);
      // The --until-terminal loop does not return a WAIT tick; it prints the
      // poll-progress.mts line (writeWaitProgress) and keeps polling.
      const reason = snapshot(fixture).match(/^WAIT: (.+)$/m)[1];
      return {
        shepherd: [shepherdTick(`[poll tick 1 / +0s] WAIT — ${reason}\n`)],
        // Check runs.
        event: { wake: "change", detectors: 1 },
        gh: ghObserve(state),
        mcp: mcpObserve(state),
      };
    },
  },

  {
    id: "review-deluge",
    weight: 0.1,
    title: "Work through 115 review items under the review output budget",
    note: "Fixture 155 at a 3000-character `iterate.review-output-max-chars`: 60 active threads, 25 comments, 2 changes-requested reviews, 6 summaries and 22 first-look or edited items. Shepherd shows them in three batches (40, 42, 33) and replies to each batch's threads with one `apply review`; the baselines read everything at once and reply to all 60 threads one by one.",
    arms() {
      const fixture = "155-triage-review-output-capped";
      const state = fixtureState(fixture);
      const ticks = [snapshot(fixture), followUpTick(2), followUpTick(3)];
      const repliesIn = (text) => text.match(/--reply-thread-ids (\S+)/)?.[1].split(",") ?? [];
      const shepherd = [];
      for (const text of ticks) {
        shepherd.push(shepherdTick(text, shepherd.length + 1));
        const replied = repliesIn(text);
        if (replied.length)
          shepherd.push(shepherdApply(text, { repliedThreads: replied }, shepherd.length + 1));
      }
      const active = state.reviewThreads.filter((t) => !t.isResolved);
      return {
        shepherd,
        // Reviews, review comments and issue comments, then review comments
        // again for the replies.
        event: { wake: "change", detectors: 4 },
        gh: [...ghObserve(state), ...active.map((_, i) => ghReply(fixtureCommentId(i)))],
        mcp: [...mcpObserve(state), ...active.map((_, i) => mcpReply(fixtureCommentId(i)))],
      };
    },
  },

  {
    id: "check-annotations",
    weight: 0.25,
    title: "Failing external check with line annotations",
    note: "gh must find the check-run ID, then fetch its annotations. The GitHub MCP server has no annotations tool.",
    gaps: { mcp: "cannot read check annotations" },
    arms() {
      const fixture = "42-triage-check-annotations";
      const state = fixtureState(fixture);
      const annotations = fixtureInput(fixture).checkAnnotationsByCheckId;
      // The fixture's run has two annotations, so it still needs the batch read.
      const annotationApi = annotationBatchApi(
        Object.keys(annotations).length,
        Object.values(annotations).filter((list) => list.length === 1).length,
      );
      return {
        shepherd: [
          {
            ...shepherdTick(snapshot(fixture)),
            // The annotated check runs' first look runs the annotation
            // supplement on either transport.
            api: gql(SHEPHERD_TICK_API.graphqlPoints + annotationApi.graphqlPoints),
            apiRest: rest(SHEPHERD_TICK_API_REST.restCore + annotationApi.restCore),
            apiCloud: rest(SHEPHERD_TICK_API_CLOUD.restCore + annotationApi.restCore),
          },
        ],
        // Check runs.
        event: { wake: "change", detectors: 1 },
        gh: [
          ...ghObserve(state),
          {
            phase: 2,
            via: "bash",
            cmd: `gh api repos/owner/repo/commits/${state.headRefOid}/check-runs --jq '.check_runs[] | select(.conclusion == "failure") | {id, name, output: {title: .output.title, summary: .output.summary, annotations_count: .output.annotations_count}}'`,
            out: ghFailingCheckRuns(state, annotations),
          },
          {
            phase: 3,
            via: "bash",
            cmd: "gh api repos/owner/repo/check-runs/30000000000/annotations",
            out: ghAnnotations(Object.values(annotations).flat()),
          },
        ],
        mcp: mcpObserve(state),
      };
    },
  },

  {
    id: "conflicts",
    weight: 0.5,
    title: "Branch conflicts with its base",
    note: "Shepherd also relays the repository's configured branch-update hint.",
    arms() {
      const fixture = "117-triage-conflicts-behind-base-hint";
      const state = fixtureState(fixture);
      return {
        // A warm REST tick charges only the reads the base push moved.
        shepherd: [
          {
            ...shepherdTick(snapshot(fixture)),
            apiRest: rest(CONFLICT_CHANGED_READS),
            apiCloud: rest(CONFLICT_CHANGED_READS + SHEPHERD_WAIT_TICK_API_CLOUD.restCore),
          },
        ],
        // The pull: its mergeable state turns dirty.
        event: { wake: "change", detectors: 1 },
        gh: ghObserve(state),
        mcp: mcpObserve(state),
      };
    },
  },

  {
    id: "merge",
    weight: 0.5,
    title: "Merge a ready PR",
    note: "Half of sessions run with --merge. Shepherd prints the guarded merge command.",
    arms() {
      const fixture = "64-merge-ready-delay-elapsed";
      const state = fixtureState(fixture);
      const merged = "✓ Merged pull request owner/repo#42 (Fixture PR)\n";
      return {
        shepherd: [
          // The READY refresh stands in for the countdown's first READY tick, which pays it cold.
          readyTick(receiptTick(snapshot(fixture))),
          shepherdMerge(
            "gh pr merge 42 --repo owner/repo --match-head-commit abc123 --auto --merge",
            merged,
          ),
        ],
        // nextCheck: the ready delay elapsed.
        event: { wake: "timer", detectors: 0 },
        gh: [
          ...ghObserve(state),
          {
            phase: 2,
            via: "bash",
            cmd: `gh pr merge 42 -R owner/repo --match-head-commit ${state.headRefOid} --merge`,
            out: merged,
          },
        ],
        mcp: [...mcpObserve(state), mcpMerge(42, state.headRefOid)],
      };
    },
  },

  {
    id: "merge-queue",
    weight: 0.25,
    title: "Enqueue a ready PR on a merge-queue branch",
    note: "`gh pr merge` enqueues on its own. The REST merge behind MCP's merge_pull_request is refused on a queue branch, and the GitHub MCP server has no enqueue tool.",
    gaps: { mcp: "cannot enqueue" },
    arms() {
      const fixture = "65-merge-queue-required-command";
      const state = fixtureState(fixture);
      const queued =
        "✓ Pull request owner/repo#42 will be added to the merge queue for main when ready\n";
      return {
        shepherd: [
          // The READY refresh stands in for the countdown's first READY tick, which pays it cold.
          readyTick(receiptTick(snapshot(fixture))),
          shepherdMerge("gh pr merge 42 --repo owner/repo --match-head-commit abc123", queued),
        ],
        // nextCheck: the ready delay elapsed.
        event: { wake: "timer", detectors: 0 },
        gh: [
          ...ghObserve(state),
          {
            phase: 2,
            via: "bash",
            cmd: `gh pr merge 42 -R owner/repo --match-head-commit ${state.headRefOid}`,
            out: queued,
          },
        ],
        mcp: [
          ...mcpObserve(state),
          mcpCall(
            2,
            "merge_pull_request",
            { pullNumber: 42, merge_method: "merge", expectedHeadSha: state.headRefOid },
            "failed to merge pull request: PUT https://api.github.com/repos/owner/repo/pulls/42/merge: 405 Changes must be made through the merge queue []",
          ),
        ],
      };
    },
  },
];

export const SCENARIOS = [
  ...PR_SCENARIOS.map((s) => ({ session: "pr", ...s })),
  setupScenario({ id: "stack-setup", session: "stack" }),
  ...STACK_SCENARIOS,
];
