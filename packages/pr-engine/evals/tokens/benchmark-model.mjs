import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import {
  BACKGROUND_ACK,
  DETECTOR_POLL_SECONDS,
  EVENT_DETECTORS,
  GRAPHQL_WAIT_DETECTORS,
  GRAPHQL_DETECTOR_SEED,
  MCP_API,
  RECONCILE_MINUTES,
  snapshot,
  MODEL,
  SHEPHERD_TICK_API,
  SHEPHERD_WAIT_TICK_API_REST,
  SHEPHERD_WAIT_TICK_API_CLOUD,
  CI_POLL_CHANGED_READS,
  TOKENS_DIR,
  apiTotals,
  cost,
  readJson,
  inputTokens,
} from "./lib.mjs";
import { GH_WATCH_SECONDS, SCENARIOS, eventArm } from "./scenarios.mjs";
import { findLosses, lossKey, readGateLists } from "./gate.mjs";
import { atCharsPerToken, measuredCharsPerToken } from "./sessions.mjs";

const ARMS = ["shepherd", "gh", "mcp"];
const METRICS = ["calls", "turns", "toolTokens", "ite"];
export const SESSIONS = {
  pr: "Typical PR session",
  stack: "Typical stack session",
};

export const schemas = readJson("mcp-tool-schemas.json");
export const API_CHECK = readJson("api-usage-check.json");
export const eagerTokens = inputTokens("x".repeat(schemas.eagerChars));
if (MCP_API.source !== schemas.source)
  throw new Error(
    `data/mcp-api-map.json is pinned to ${MCP_API.source}, the schemas to ${schemas.source}; re-run record.mjs`,
  );

// Setup output stays in context for the rest of the session: the skill and
// playbooks for shepherd, the loaded tool schemas for MCP. Each setup scenario
// reports, per later scenario, how much each arm has loaded by then.
// `exclude` leaves out steps a comparison drops, and their loads with them.
const setupCarry = (exclude) =>
  Object.assign({}, ...SCENARIOS.filter((s) => s.setup).map((s) => s.arms(exclude).carry));
const BASE_CTX = { carry: setupCarry(), eagerTokens };

/** Sum cost results, each scaled by a weight. */
function addCosts(parts) {
  const keys = ["calls", "turns", "toolTokens", "ite", "truncated"];
  return Object.fromEntries(
    keys.map((k) => {
      const sum = parts.reduce((t, [c, w]) => t + w * c[k], 0);
      return [k, k === "ite" || k === "toolTokens" ? Math.round(sum) : Math.round(sum * 10) / 10];
    }),
  );
}

// --- baseline strategies -------------------------------------------------------
//
// "parallel" fires every read in the first turn (generous on turns, wasteful on
// tokens when the PR is already terminal). "stateFirst" spends a first turn on
// the PR's state alone and reads the rest in the next, or stops when the PR is
// terminal. Each baseline takes the cheaper strategy for every step, so a
// frugal agent is not undercut by a strawman.

export const STRATEGIES = ["parallel", "stateFirst"];

function stateFirstGh(calls, s) {
  const view = calls.find((c) => /^gh pr view /.test(c.cmd));
  if (!view) return calls;
  const { state, isDraft } = JSON.parse(view.out);
  const tiny = {
    phase: 1,
    via: "bash",
    cmd: view.cmd.replace(/--json \S+/, "--json state,isDraft"),
    out: JSON.stringify({ isDraft, state }),
  };
  if (s.terminal) return [tiny];
  return [tiny, ...calls.map((c) => ({ ...c, phase: c.phase + 1 }))];
}

function stateFirstMcp(calls, s) {
  const get = calls.find((c) => c.cmd.startsWith("pull_request_read") && /"get"/.test(c.cmd));
  if (!get) return calls;
  if (s.terminal) return [get];
  return [get, ...calls.filter((c) => c !== get).map((c) => ({ ...c, phase: c.phase + 1 }))];
}

function applyStrategy(arms, s, strategy) {
  if (strategy === "parallel" || s.setup || s.session !== "pr") return arms;
  return { ...arms, gh: stateFirstGh(arms.gh, s), mcp: stateFirstMcp(arms.mcp, s) };
}

function buildRows(strategy, ctx = BASE_CTX) {
  return SCENARIOS.map((s) => buildRow(s, strategy, ctx));
}

function buildRow(s, strategy, { carry, eagerTokens, exclude, baseline } = BASE_CTX) {
  const arms = applyStrategy(s.setup ? s.arms(exclude) : s.arms(baseline), s, strategy);
  const carried = (arm) => (s.setup ? 0 : (carry[s.id]?.[arm] ?? 0));
  // A setup row adds its lazy loads, each at the share of sessions that trigger it.
  const armCost = (a) =>
    s.setup
      ? addCosts([
          [cost(arms[a]), 1],
          ...(arms.loads ?? []).filter((l) => l.arm === a).map((l) => [cost(l.calls), l.share]),
        ])
      : cost(arms[a], { extraContext: carried(a) });
  const result = Object.fromEntries(ARMS.map((a) => [a, armCost(a)]));
  // Sensitivity: the whole GitHub toolset in context on every request instead
  // of the few schemas the setup scenario loads on demand.
  result.mcpEager = s.setup ? cost([]) : cost(arms.mcp, { extraContext: eagerTokens });
  // The same step with nothing carried in context: its variable cost. The rest
  // of the row (all of a setup row) is fixed cost: setup, and keeping it in
  // context on every request.
  const bare = Object.fromEntries(ARMS.map((a) => [a, s.setup ? cost([]) : cost(arms[a])]));
  bare.mcpEager = s.setup ? cost([]) : cost(arms.mcp);
  // Event arm (informational, not gated): the same skill and setup, with the
  // waiting done by a background `wait` (scenarios.mjs `eventArm`).
  const event = s.setup ? [] : eventArm(arms);
  result.event = s.setup ? result.shepherd : cost(event, { extraContext: carried("shepherd") });
  bare.event = s.setup ? cost([]) : cost(event);
  // Rate-limit cost (deterministic, assumed). Setup loads touch no API.
  const api = {
    shepherd: apiTotals(arms.shepherd),
    shepherdRest: apiTotals(arms.shepherd, { transport: "rest" }),
    shepherdCloud: apiTotals(arms.shepherd, { transport: "cloud" }),
    gh: apiTotals(arms.gh),
    mcp: apiTotals(arms.mcp),
    event: apiTotals(event),
    eventProxy: apiTotals(event, { transport: "proxy" }),
  };
  return {
    id: s.id,
    session: s.session,
    setup: s.setup === true,
    title: s.title,
    note: arms.note ?? s.note,
    gaps: s.gaps ?? {},
    weight: s.weight,
    strategy,
    eventWake: s.setup ? null : arms.event.wake,
    ...result,
    variable: bare,
    api,
  };
}

const rowsByStrategy = Object.fromEntries(STRATEGIES.map((st) => [st, buildRows(st)]));

/** Per step, each baseline arm takes whichever strategy costs it less. */
const pickRows = (byStrategy) =>
  byStrategy.parallel.map((base, i) => {
    const alt = byStrategy.stateFirst[i];
    const pick = (arm) => (alt[arm].ite < base[arm].ite ? alt : base);
    const gh = pick("gh");
    const mcp = pick("mcp");
    const eager = alt.mcpEager.ite < base.mcpEager.ite ? alt : base;
    return {
      ...base,
      gh: gh.gh,
      mcp: mcp.mcp,
      mcpEager: eager.mcpEager,
      variable: {
        ...base.variable,
        gh: gh.variable.gh,
        mcp: mcp.variable.mcp,
        mcpEager: eager.variable.mcpEager,
      },
      api: { ...base.api, gh: gh.api.gh, mcp: mcp.api.mcp },
      stateFirst: { gh: gh.strategy === "stateFirst", mcp: mcp.strategy === "stateFirst" },
    };
  });
export const rows = pickRows(rowsByStrategy);

function round(n) {
  return Math.round(n * 10) / 10;
}

/** Weighted sums over one session's scenarios. */
function totals(sessionRows) {
  return Object.fromEntries(
    [...ARMS, "mcpEager"].map((a) => [
      a,
      Object.fromEntries(
        [...METRICS, "truncated"].map((m) => {
          const sum = sessionRows.reduce((t, r) => t + r.weight * r[a][m], 0);
          // Weights can be fractional; whole tokens read better than half ones.
          return [m, m === "ite" || m === "toolTokens" ? Math.round(sum) : round(sum)];
        }),
      ),
    ]),
  );
}

/** Split a session's cost into fixed (setup and its carriage) and variable. */
function split(sessionRows) {
  return Object.fromEntries(
    [...ARMS, "mcpEager"].map((a) => {
      const sum = (pick) => Math.round(sessionRows.reduce((t, r) => t + r.weight * pick(r), 0));
      const totalIte = sum((r) => r[a].ite);
      const variableIte = sum((r) => r.variable[a].ite);
      const totalTokens = sum((r) => r[a].toolTokens);
      const variableTokens = sum((r) => r.variable[a].toolTokens);
      return [
        a,
        {
          fixedTokens: totalTokens - variableTokens,
          fixedIte: totalIte - variableIte,
          variableTokens,
          variableIte,
          totalIte,
        },
      ];
    }),
  );
}

/** Fraction of the baseline that pr-shepherd saves; negative means it costs more. */
export const saving = (base, ours) => (base === 0 ? (ours === 0 ? 0 : -Infinity) : 1 - ours / base);

export const BASELINE_KEYS = ["gh", "mcp", "mcpEager"];

const sessionsOf = (rows) =>
  Object.fromEntries(
    Object.keys(SESSIONS).map((key) => {
      const sessionRows = rows.filter((r) => r.session === key);
      const total = totals(sessionRows);
      const summary = Object.fromEntries(
        BASELINE_KEYS.map((b) => [
          b,
          {
            session: Object.fromEntries(
              METRICS.map((m) => [m, saving(total[b][m], total.shepherd[m])]),
            ),
          },
        ]),
      );
      return [key, { total, summary, split: split(sessionRows) }];
    }),
  );
export const sessions = sessionsOf(rows);

// --- realism sweep (reported, not gated) ------------------------------------

const GATED_MODEL = {
  baseContextTokens: MODEL.baseContextTokens,
  cacheWriteMultiplier: MODEL.cacheWriteMultiplier,
  outputTokensPerTurn: MODEL.outputTokensPerTurn,
};
const REALISTIC = { cacheWriteMultiplier: 2, outputTokensPerTurn: 190 };
export const REALISM_VARIANTS = [
  { id: "gated", label: "gated model", model: GATED_MODEL },
  { id: "write", label: "1-hour cache write", model: { ...GATED_MODEL, cacheWriteMultiplier: 2 } },
  { id: "output", label: "+ measured output", model: { ...GATED_MODEL, ...REALISTIC } },
  { id: "low", label: "smaller context", model: { ...REALISTIC, baseContextTokens: 40_000 } },
  { id: "central", label: "**central**", model: { ...REALISTIC, baseContextTokens: 60_000 } },
  {
    id: "conservative",
    label: "**conservative**",
    model: { ...REALISTIC, baseContextTokens: 100_000 },
  },
  {
    id: "centralExpiry",
    label: "central + one cache expiry",
    model: { ...REALISTIC, baseContextTokens: 60_000 },
    cacheExpiries: 1,
  },
  {
    id: "conservativeExpiry",
    label: "conservative + one cache expiry",
    model: { ...REALISTIC, baseContextTokens: 100_000 },
    cacheExpiries: 1,
  },
];

/**
 * Session ITE savings vs. gh and MCP with MODEL overridden, optionally without
 * some steps. A dropped step's setup loads (playbooks, MCP schemas) and their
 * carriage go with it, as in the measured-ratio sensitivity.
 *
 * A cache expiry (a wait past the one-hour cache lifetime) makes one request
 * re-write the base context instead of reading it. Every arm pays the same
 * amount: the larger context a baseline has accumulated by then is ignored,
 * which favors the baselines.
 */
function savingsUnder(model, drop = [], cacheExpiries = 0, baseline = undefined) {
  const saved = { ...MODEL };
  Object.assign(MODEL, model);
  const expiry =
    cacheExpiries *
    (MODEL.cacheWriteMultiplier - MODEL.cacheReadMultiplier) *
    MODEL.baseContextTokens;
  try {
    const exclude = new Set(drop);
    const ctx = { carry: setupCarry(exclude), eagerTokens, exclude, baseline };
    const picked = pickRows(Object.fromEntries(STRATEGIES.map((st) => [st, buildRows(st, ctx)])));
    return {
      rows: picked,
      ...Object.fromEntries(
        Object.keys(SESSIONS).map((key) => {
          const t = totals(picked.filter((r) => r.session === key && !exclude.has(r.id)));
          const ours = t.shepherd.ite + expiry;
          const rs = picked.filter((r) => r.session === key && !exclude.has(r.id));
          const ghPoints = round(rs.reduce((n, r) => n + r.weight * r.api.gh.graphqlPoints, 0));
          return [
            key,
            {
              gh: saving(t.gh.ite + expiry, ours),
              mcp: saving(t.mcp.ite + expiry, ours),
              ghPoints,
            },
          ];
        }),
      ),
    };
  } finally {
    for (const k of Object.keys(MODEL)) if (!(k in saved)) delete MODEL[k];
    Object.assign(MODEL, saved);
  }
}

export const realism = Object.fromEntries(
  REALISM_VARIANTS.map((v) => [v.id, savingsUnder(v.model, [], v.cacheExpiries)]),
);
const centralModel = REALISM_VARIANTS.find((v) => v.id === "central").model;

// gh's `--watch` refresh: the default the report uses, and a frugal agent's
// `--interval 60`, which ties pr-shepherd's 60s poll.
export const GH_WATCH_VARIANTS = [GH_WATCH_SECONDS, 60].map((ghWatchSeconds) => ({
  ghWatchSeconds,
  ...Object.fromEntries(
    ["gated", "central", "conservative"].map((id) => {
      const v = REALISM_VARIANTS.find((x) => x.id === id);
      return [id, savingsUnder(v.model, [], 0, { ghWatchSeconds }).pr];
    }),
  ),
}));
// The PR session's biggest contributors to the gh gap under the central setting.
const drivers = realism.central.rows
  .filter((r) => r.session === "pr" && !r.setup)
  .map((r) => ({ id: r.id, gap: r.weight * (r.gh.ite - r.shepherd.ite) }))
  .sort((a, b) => b.gap - a.gap)
  .slice(0, 4)
  .map((d) => d.id);
export const realismDrops = [0, 1, 2, 3, 4].map((n) => {
  const ids = drivers.slice(0, n);
  return { ids, saving: savingsUnder(centralModel, ids).pr };
});

// --- rate-limit totals -----------------------------------------------------------

export const API_ARMS = ["shepherd", "shepherdRest", "shepherdCloud", "gh", "mcp"];

/** Weighted GraphQL points and REST core requests per session, per arm. */
export const apiSessions = Object.fromEntries(
  Object.keys(SESSIONS).map((key) => [
    key,
    Object.fromEntries(
      API_ARMS.map((a) => {
        const rs = rows.filter((r) => r.session === key);
        const sum = (f) => round(rs.reduce((t, r) => t + r.weight * r.api[a][f], 0));
        return [a, { graphqlPoints: sum("graphqlPoints"), restCore: sum("restCore") }];
      }),
    ),
  ]),
);

// Waiting on CI: pr-shepherd polls every 60s (poll.interval-seconds). A
// fingerprint hit is 1 GraphQL point. A REST poll's reads are conditional: an
// unchanged one is all 304s, and while CI runs only the changed check reads are
// charged (cloud also sends the unmetered CCR thread read).
export const POLL_SECONDS = 60;
export const waitPerHour = {
  shepherdGraphql: (3600 / POLL_SECONDS) * SHEPHERD_TICK_API.graphqlPoints,
  shepherdRest:
    (3600 / POLL_SECONDS) * (SHEPHERD_WAIT_TICK_API_REST.restCore + CI_POLL_CHANGED_READS),
  shepherdCloud:
    (3600 / POLL_SECONDS) * (SHEPHERD_WAIT_TICK_API_CLOUD.restCore + CI_POLL_CHANGED_READS),
  shepherdRestIdle: (3600 / POLL_SECONDS) * SHEPHERD_WAIT_TICK_API_REST.restCore,
  shepherdCloudIdle: (3600 / POLL_SECONDS) * SHEPHERD_WAIT_TICK_API_CLOUD.restCore,
  ghWatchGraphql: 3600 / GH_WATCH_SECONDS,
  mcpRest: (3600 / POLL_SECONDS) * 2,
};

// --- event arm (informational, not gated) -------------------------------------
//
// Kept out of `sessions`, `apiSessions` and `findLosses`, so the gate and the
// pending list see exactly the arms they saw before.

const EVENT_ARMS = ["event", "shepherd", "gh", "mcp"];
export const EVENT_API_ARMS = ["event", "eventProxy", "shepherd", "gh", "mcp"];
export const eventSessions = Object.fromEntries(
  Object.keys(SESSIONS).map((key) => {
    const rs = rows.filter((r) => r.session === key);
    const sum = (pick) => rs.reduce((t, r) => t + r.weight * pick(r), 0);
    const tokens = Object.fromEntries(
      EVENT_ARMS.map((a) => [
        a,
        Object.fromEntries(
          METRICS.map((m) => {
            const v = sum((r) => r[a][m]);
            return [m, m === "ite" || m === "toolTokens" ? Math.round(v) : round(v)];
          }),
        ),
      ]),
    );
    const api = Object.fromEntries(
      EVENT_API_ARMS.map((a) => [
        a,
        {
          graphqlPoints: round(sum((r) => r.api[a].graphqlPoints)),
          restCore: round(sum((r) => r.api[a].restCore)),
        },
      ]),
    );
    const wakes = round(sum((r) => (r.eventWake && r.eventWake !== "none" ? 1 : 0)));
    return [key, { tokens, api, wakes }];
  }),
);

// An idle hour: nothing changes. The poll arm's blocking call costs no turn;
// a `--timeout 4.5m` poll (the bounded foreground mode for hosts without wake-on-exit, per the skill's Waiting playbook) returns a
// WAIT tick and is called again. It declines a sleep that does not fit in its
// timeout (poll.mts), so each call runs ticks at 0, 60, ... 240s and returns
// after the last. The event arm's detectors all answer 304, and the reconcile
// timer wakes the agent with a WAIT tick.
const BOUNDED_TIMEOUT_SECONDS = 270;
const BOUNDED_INTERVAL_SECONDS = 60;
export const boundedTicks = Math.floor(BOUNDED_TIMEOUT_SECONDS / BOUNDED_INTERVAL_SECONDS) + 1;
export const BOUNDED_POLL_SECONDS = (boundedTicks - 1) * BOUNDED_INTERVAL_SECONDS;
const PR_REF = "'owner/repo#42'";
const PR_CMD = `pulse engine ${PR_REF}`;
const idleCarry = BASE_CTX.carry["ci-wait"]?.shepherd ?? 0;
const waitText = snapshot("09-wait-in-progress-ci");
// poll-progress.mts, default (non-quiet) status: one line per sleeping tick.
const waitReason = waitText.match(/^WAIT: (.+)$/m)[1];
const boundedProgress = Array.from(
  { length: boundedTicks - 1 },
  (_, i) =>
    `[poll tick ${i + 1} / +${i * BOUNDED_INTERVAL_SECONDS}s] WAIT — ${waitReason}; next tick in ${BOUNDED_INTERVAL_SECONDS}s\n`,
).join("");
const boundedWake = cost(
  [{ phase: 1, via: "bash", cmd: `${PR_CMD} --timeout 4.5m`, out: boundedProgress + waitText }],
  { extraContext: idleCarry },
);
const reconcileWake = cost(
  [
    { phase: 1, via: "bash", cmd: `pulse engine wait ${PR_REF}`, out: BACKGROUND_ACK },
    { phase: 2, via: "bash", notification: true, cmd: "", out: waitText },
  ],
  { extraContext: idleCarry },
);
const perHour = (n, wake) => ({
  wakes: round(n),
  turns: round(n * wake.turns),
  ite: Math.round(n * wake.ite),
});
export const reconcilesPerHour = 60 / RECONCILE_MINUTES;
export const idleHour = {
  // The first hour of an idle wait with no check running (e.g. a requested
  // bot review): the entering BatchPr read (the hour's first reconcile) seeds
  // the detectors, whose first poll is cold 200s; every later detector read
  // answers 304, and a BatchPr reconcile runs every RECONCILE_MINUTES.
  shepherd: {
    graphqlPoints: reconcilesPerHour * SHEPHERD_TICK_API.graphqlPoints,
    restCore: GRAPHQL_DETECTOR_SEED.restCore,
    conditional: (3600 / POLL_SECONDS) * GRAPHQL_WAIT_DETECTORS - GRAPHQL_DETECTOR_SEED.restCore,
    ...perHour(0, boundedWake),
  },
  // The detectors do not apply to a non-READY PR (lib.mjs
  // GRAPHQL_DETECTOR_SEED), e.g. a thread holds a reply: every poll reads
  // BatchPr, 1 point while the PR fits its first page (an incomplete
  // fingerprint is a full read, not a hit). A READY PR also re-reads
  // mergeability over REST every poll, which this row excludes.
  shepherdNoDetectors: {
    graphqlPoints: (3600 / POLL_SECONDS) * SHEPHERD_TICK_API.graphqlPoints,
    restCore: 0,
    conditional: 0,
    ...perHour(0, boundedWake),
  },
  shepherdBounded: {
    graphqlPoints: round(
      (3600 / BOUNDED_POLL_SECONDS) * boundedTicks * SHEPHERD_TICK_API.graphqlPoints,
    ),
    restCore: 0,
    conditional: 0,
    ...perHour(3600 / BOUNDED_POLL_SECONDS, boundedWake),
  },
  event: {
    graphqlPoints: reconcilesPerHour * SHEPHERD_TICK_API.graphqlPoints,
    restCore: 0,
    conditional: (3600 / DETECTOR_POLL_SECONDS) * EVENT_DETECTORS.length,
    ...perHour(reconcilesPerHour, reconcileWake),
  },
  eventProxy: {
    graphqlPoints: 0,
    restCore: 0,
    conditional: 0,
    ...perHour(reconcilesPerHour, reconcileWake),
  },
};

/** Sensitivity: each baseline's session cost under each pure strategy. */
export const strategyTotals = Object.fromEntries(
  Object.keys(SESSIONS).map((key) => [
    key,
    Object.fromEntries(
      STRATEGIES.map((st) => {
        const rs = rowsByStrategy[st].filter((r) => r.session === key);
        return [
          st,
          Object.fromEntries(
            ["shepherd", "gh", "mcp"].map((a) => [
              a,
              Math.round(rs.reduce((t, r) => t + r.weight * r[a].ite, 0)),
            ]),
          ),
        ];
      }),
    ),
  ]),
);

const calibrationPath = join(TOKENS_DIR, "data", "calibration.json");
export const calibration = existsSync(calibrationPath)
  ? JSON.parse(readFileSync(calibrationPath, "utf8"))
  : null;

// --- sensitivity: measured characters per token ----------------------------------
//
// The model reads every arm at MODEL.charsPerToken. The real sessions measured
// pr-shepherd's output denser than tool output overall (sessions.mjs), so this
// re-scores every step with pr-shepherd's own output at its measured ratio and
// every other tool result, in any arm, at the overall one. The pr-shepherd fit
// sampled only pr-shepherd results, so a gh log read, the skill load or a
// playbook Read in the shepherd arm takes the overall ratio, like the same read
// in a baseline. No session used GitHub MCP, so MCP's ratio is assumed.

export const MEASURED_CPT = measuredCharsPerToken();
export const cptMeasured = MEASURED_CPT.shepherd != null && MEASURED_CPT.baseline != null;

/**
 * Every row but the `exclude`d steps, re-costed with tokens counted at `cpt`
 * characters each, and pr-shepherd's own output at `cliCpt`. Setup rows and
 * their carry leave out the excluded steps' loads.
 */
const rowsAtCpt = (cpt, exclude = new Set(), cliCpt = null) =>
  atCharsPerToken(
    cpt,
    () => {
      const ctx = {
        carry: setupCarry(exclude),
        eagerTokens: inputTokens("x".repeat(schemas.eagerChars)),
        exclude,
      };
      return pickRows(Object.fromEntries(STRATEGIES.map((st) => [st, buildRows(st, ctx)]))).filter(
        (r) => !exclude.has(r.id),
      );
    },
    cliCpt,
  );
/** pr-shepherd's output at its measured ratio, every other result at the overall one. */
const measuredRowsOf = (exclude) =>
  // With either ratio unmeasured, every result keeps the model's: no partial re-score.
  cptMeasured
    ? rowsAtCpt(MEASURED_CPT.baseline, exclude, MEASURED_CPT.shepherd)
    : rowsAtCpt(null, exclude);
const cptRows = measuredRowsOf();
/**
 * Per baseline, the steps where pr-shepherd or that baseline gains a truncated
 * or rejected call at the measured ratios. That arm no longer finishes the
 * step, so its lower cost is not a saving: the comparison with that baseline
 * leaves these steps out on both sides. Other baselines keep them.
 */
export const cptIncomplete = Object.fromEntries(
  BASELINE_KEYS.map((b) => [
    b,
    new Set(
      cptRows.flatMap((r, i) =>
        ["shepherd", b].some((a) => r[a].truncated > rows[i][a].truncated) ? [i] : [],
      ),
    ),
  ]),
);
/**
 * The step sets each baseline is compared on, at the model's ratio and the
 * measured ones, with setup rebuilt over the steps left.
 */
export const cptCompare = Object.fromEntries(
  BASELINE_KEYS.map((b) => {
    const exclude = new Set(rows.filter((_, i) => cptIncomplete[b].has(i)).map((r) => r.id));
    const baseRows = exclude.size ? rowsAtCpt(null, exclude) : rows;
    const measuredRows = exclude.size ? measuredRowsOf(exclude) : cptRows;
    return [
      b,
      {
        baseRows,
        baseSessions: sessionsOf(baseRows),
        measuredRows,
        measuredSessions: sessionsOf(measuredRows),
      },
    ];
  }),
);

/** Whether a per-result token charge could only add to the baselines' side. */
export const baselinesNeverFewerCalls = rows.every((r) =>
  BASELINE_KEYS.every((b) => r[b].calls >= r.shepherd.calls),
);

const baseLosses = findLosses({ rows, sessions, apiSessions });
const baseLossKeys = new Set(baseLosses.map(lossKey));
/** Token losses that appear only at the measured ratios: gated like any other. */
export const cptFlips = BASELINE_KEYS.flatMap((b) => {
  const c = cptCompare[b];
  const ofBaseline = (ls) =>
    ls.filter((l) => l.baseline === b && (l.metric === "ite" || l.metric === "toolTokens"));
  const before = new Set(
    ofBaseline(findLosses({ rows: c.baseRows, sessions: c.baseSessions, apiSessions })).map(
      lossKey,
    ),
  );
  return ofBaseline(
    findLosses({ rows: c.measuredRows, sessions: c.measuredSessions, apiSessions }),
  ).filter((l) => !baseLossKeys.has(lossKey(l)) && !before.has(lossKey(l)));
}).map((l) => ({ ...l, where: `chars-per-token:${l.where}` }));
export const losses = [...baseLosses, ...cptFlips];
export const { pending, structural } = readGateLists();
export const structuralKeys = new Map(structural.map((s) => [lossKey(s), s]));
export const pendingLosses = losses.filter((l) => !structuralKeys.has(lossKey(l)));
export const structuralLosses = losses.filter((l) => structuralKeys.has(lossKey(l)));
