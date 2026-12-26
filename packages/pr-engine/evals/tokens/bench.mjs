#!/usr/bin/env node
// Token-cost benchmark: pr-shepherd vs. an agent on the gh CLI or the GitHub
// MCP server. Offline and deterministic. It writes evals/tokens/REPORT.md, and
// CI fails when the committed report is stale.
//
//   node evals/tokens/bench.mjs           # rewrite REPORT.md
//   node evals/tokens/bench.mjs --json    # print the raw numbers instead
//   node evals/tokens/bench.mjs --check   # fail on a loss not accepted in pending-losses.json
//
// Method and limits: README.md. Scenarios: scenarios.mjs. Cost model: lib.mjs.

import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BASE_BEHIND_GRAPHQL,
  DETECTOR_POLL_SECONDS,
  EVENT_DETECTORS,
  GRAPHQL_WAIT_DETECTORS,
  GRAPHQL_DETECTOR_SEED,
  MCP_API,
  RECONCILE_MINUTES,
  MODEL,
  SHEPHERD_RECEIPT_TICK_API,
  SHEPHERD_TICK_API,
  SHEPHERD_TICK_API_REST,
  SHEPHERD_TICK_API_CLOUD,
  SHEPHERD_WAIT_TICK_API_REST,
  SHEPHERD_WAIT_TICK_API_CLOUD,
  CI_POLL_CHANGED_READS,
  CI_SETTLE_CHANGED_READS,
  CONFLICT_CHANGED_READS,
  TOKENS_DIR,
  annotationBatchApi,
  mcpVerificationNote,
  recordedAction,
} from "./lib.mjs";
import { GH_WATCH_SECONDS } from "./scenarios.mjs";
import { checkPending, lossKey, structuralEntry } from "./gate.mjs";
import { realSessionsSection } from "./sessions.mjs";
import {
  SESSIONS,
  schemas,
  API_CHECK,
  eagerTokens,
  STRATEGIES,
  rows,
  saving,
  BASELINE_KEYS,
  sessions,
  REALISM_VARIANTS,
  realism,
  GH_WATCH_VARIANTS,
  realismDrops,
  API_ARMS,
  apiSessions,
  POLL_SECONDS,
  waitPerHour,
  EVENT_API_ARMS,
  eventSessions,
  boundedTicks,
  BOUNDED_POLL_SECONDS,
  reconcilesPerHour,
  idleHour,
  strategyTotals,
  calibration,
  MEASURED_CPT,
  cptMeasured,
  cptIncomplete,
  cptCompare,
  baselinesNeverFewerCalls,
  cptFlips,
  losses,
  structuralKeys,
  pendingLosses,
  structuralLosses,
  pending,
  structural,
} from "./benchmark-model.mjs";

if (process.argv.includes("--check")) {
  const {
    unlisted,
    stale,
    pending: pendingEntries,
    wrongIssue,
    duplicate,
    missingReason,
  } = checkPending(losses, pending, structural);
  const fail =
    unlisted.length +
      stale.length +
      pendingEntries.length +
      wrongIssue.length +
      duplicate.length +
      missingReason.length >
    0;
  console.log(
    `bench gate: ${losses.length} losses vs. a baseline, ${pending.length} pending entries, ${structural.length} accepted as structural`,
  );
  if (unlisted.length) {
    console.error(
      `\n✗ ${unlisted.length} loss(es) not accepted as structural. Fix them, or, with an owner decision or a floor no plan can beat, add these to the \`structural\` list in evals/tokens/pending-losses.json with that reason (README.md "The gate"):`,
    );
    for (const l of unlisted) console.error(`  ${lossKey(l)}: ${l.ours} vs ${l.theirs}`);
    console.error("");
    for (const l of unlisted) console.error(`    ${JSON.stringify(structuralEntry(l))},`);
  }
  if (stale.length) {
    console.error(
      `\n✗ ${stale.length} pending or structural entr(y/ies) no longer a loss. Remove them from evals/tokens/pending-losses.json:`,
    );
    for (const p of stale) console.error(`  ${lossKey(p)}`);
  }
  if (pendingEntries.length) {
    console.error(
      `\n✗ ${pendingEntries.length} pending entr(y/ies). The pending list must stay empty: fix each loss, or accept it as structural with an owner-decision or floor reason:`,
    );
    for (const p of pendingEntries) console.error(`  ${lossKey(p)}`);
  }
  if (wrongIssue.length) {
    console.error(`\n✗ ${wrongIssue.length} pending entr(y/ies) link the wrong issue:`);
    for (const p of wrongIssue) console.error(`  ${lossKey(p)}: #${p.issue}`);
  }
  if (duplicate.length) {
    console.error(`\n✗ ${duplicate.length} duplicate pending or structural entr(y/ies):`);
    for (const p of duplicate) console.error(`  ${lossKey(p)}`);
  }
  if (missingReason.length) {
    console.error(`\n✗ ${missingReason.length} structural entr(y/ies) without a reason:`);
    for (const s of missingReason) console.error(`  ${lossKey(s)}`);
  }
  if (!fail)
    console.log("✓ every loss is structural with a reason; nothing pending; no entry is stale");
  process.exit(fail ? 1 : 0);
}

if (process.argv.includes("--json")) {
  console.log(
    JSON.stringify(
      {
        model: MODEL,
        eagerTokens,
        rows,
        sessions,
        apiSessions,
        waitPerHour,
        strategyTotals,
        eventSessions,
        idleHour,
        charsPerTokenSensitivity: {
          measured: MEASURED_CPT,
          // Per baseline: the steps left out of its comparison, and each
          // session's totals over the rest at the measured ratios.
          incomplete: Object.fromEntries(
            BASELINE_KEYS.map((b) => [
              b,
              rows.filter((_, i) => cptIncomplete[b].has(i)).map((r) => r.id),
            ]),
          ),
          sessions: Object.fromEntries(
            BASELINE_KEYS.map((b) => [
              b,
              Object.fromEntries(
                Object.entries(cptCompare[b].measuredSessions).map(([k, v]) => [
                  k,
                  { total: { shepherd: v.total.shepherd, [b]: v.total[b] } },
                ]),
              ),
            ]),
          ),
          flips: cptFlips,
        },
        losses,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

// --- report -----------------------------------------------------------------

const pct = (f) => {
  if (!Number.isFinite(f)) return "n/a";
  const n = Math.round(f * 100);
  return n === 0 ? "0%" : `${n > 0 ? "−" : "+"}${Math.abs(n)}%`;
};
const signed = (n) => (n === 0 ? "0" : `${n > 0 ? "+" : "−"}${num(Math.abs(n))}`);
const num = (n) => n.toLocaleString("en-US", { maximumFractionDigits: 1 });
const BASELINES = { gh: "gh CLI", mcp: "GitHub MCP", mcpEager: "GitHub MCP, eager tools" };
const METRIC_LABELS = {
  ite: "cost (ITE)",
  toolTokens: "tool tokens",
  turns: "turns",
  calls: "tool calls",
  graphqlPoints: "GraphQL points",
  restCore: "REST core requests",
};

const lines = [];
const out = (s = "") => lines.push(s);

const savingTable = (summary) => {
  out("| vs. baseline | tool calls | turns | tool tokens | cost (ITE) |");
  out("| --- | --- | --- | --- | --- |");
  for (const [b, label] of Object.entries(BASELINES)) {
    const s = summary[b];
    out(`| ${label} | ${pct(s.calls)} | ${pct(s.turns)} | ${pct(s.toolTokens)} | ${pct(s.ite)} |`);
  }
  out();
};

out("# Token-cost report");
out();
out("<!-- Generated by `node evals/tokens/bench.mjs`. Do not edit by hand. -->");
out();
out(
  "Change in cost when an agent uses pr-shepherd instead of a baseline. A negative number means pr-shepherd costs less.",
);
out();

// --- summary ------------------------------------------------------------------

const sess = (key, b, m = "ite") => pct(sessions[key].summary[b].session[m]);
const share = (key) => {
  const p = sessions[key].split.shepherd;
  return `${Math.round((100 * p.fixedIte) / p.totalIte)}%`;
};
const apiPct = (key, b, f) => {
  const a = apiSessions[key];
  return pct(saving(a[b][f], a.shepherd[f]));
};

const realismPair = (session, base) =>
  `**${pct(realism.central[session][base])}** / ${pct(realism.conservative[session][base])}`;

const headline = [
  "| session | cost vs. gh | cost vs. MCP | turns vs. gh / MCP | tool tokens vs. gh / MCP |",
  "| --- | --- | --- | --- | --- |",
  ...Object.entries({ pr: "single PR", stack: "PR stack" }).map(
    ([k, label]) =>
      `| ${label} | **${sess(k, "gh")}** | **${sess(k, "mcp")}** | ${sess(k, "gh", "turns")} / ${sess(k, "mcp", "turns")} | ${sess(k, "gh", "toolTokens")} / ${sess(k, "mcp", "toolTokens")} |`,
  ),
  "",
  `Realism sweep (REPORT.md; central at a 60k context, conservative at 100k, both with Claude Code's 1-hour cache write and measured output per turn), cost central / conservative: single PR ${realismPair("pr", "gh")} vs. gh and ${realismPair("pr", "mcp")} vs. MCP; stack ${realismPair("stack", "gh")} and ${realismPair("stack", "mcp")}. Every figure assumes a warm cache.`,
  "",
  "GitHub rate limit per session (deterministic, assumed; see the Method section):",
  "",
  "| session | GraphQL points: pr-shepherd / gh / MCP | REST core: pr-shepherd / gh / MCP | pr-shepherd on the REST transport | pr-shepherd on cloud REST |",
  "| --- | --- | --- | --- | --- |",
  ...Object.entries({ pr: "single PR", stack: "PR stack" }).map(([k, label]) => {
    const a = apiSessions[k];
    return `| ${label} | ${num(a.shepherd.graphqlPoints)} / ${num(a.gh.graphqlPoints)} / ${num(a.mcp.graphqlPoints)} | ${num(a.shepherd.restCore)} / ${num(a.gh.restCore)} / ${num(a.mcp.restCore)} | ${num(a.shepherdRest.restCore)} core + ${num(a.shepherdRest.graphqlPoints)} points | ${num(a.shepherdCloud.restCore)} core + ${num(a.shepherdCloud.graphqlPoints)} points |`;
  }),
];

out("## Summary");
out();
out(
  `- **Cost (ITE).** PR session ${sess("pr", "gh")} vs. gh and ${sess("pr", "mcp")} vs. GitHub MCP; stack session ${sess("stack", "gh")} and ${sess("stack", "mcp")}.`,
);
out(
  `- **Fixed vs. variable.** The skill and playbooks are ${share("pr")} of pr-shepherd's PR-session cost and ${share("stack")} of its stack-session cost; on variable cost alone it is ${pct(saving(sessions.pr.split.gh.variableIte, sessions.pr.split.shepherd.variableIte))} vs. gh in a PR session and ${pct(saving(sessions.stack.split.gh.variableIte, sessions.stack.split.shepherd.variableIte))} in a stack session.`,
);
out(
  `- **GitHub rate limit (assumed).** In a PR session pr-shepherd spends ${num(apiSessions.pr.shepherd.graphqlPoints)} GraphQL points and ${num(apiSessions.pr.shepherd.restCore)} REST requests; gh ${num(apiSessions.pr.gh.graphqlPoints)} and ${num(apiSessions.pr.gh.restCore)}; MCP ${num(apiSessions.pr.mcp.graphqlPoints)} and ${num(apiSessions.pr.mcp.restCore)}. GraphQL points ${apiPct("pr", "gh", "graphqlPoints")} vs. gh and ${apiPct("pr", "mcp", "graphqlPoints")} vs. MCP; REST requests ${apiPct("pr", "gh", "restCore")} and ${apiPct("pr", "mcp", "restCore")}.`,
);
out(
  `- **Waiting on CI, per hour.** pr-shepherd spends ${waitPerHour.shepherdGraphql} GraphQL points on the GraphQL transport (one fingerprint hit per ${POLL_SECONDS}s poll) and about ${waitPerHour.shepherdRest} REST requests on the REST transport (${waitPerHour.shepherdCloud} on cloud REST), whose conditional reads charge only the check reads CI changes; an unchanged wait (no CI running) costs ${waitPerHour.shepherdRestIdle} REST requests an hour (${waitPerHour.shepherdCloudIdle} on cloud REST, the CCR thread read) and ${idleHour.shepherd.graphqlPoints} GraphQL points (a reconcile every ${RECONCILE_MINUTES} minutes between free conditional REST detector reads). A \`gh pr checks --watch\` refresh costs ${waitPerHour.ghWatchGraphql} points; an MCP re-check about ${waitPerHour.mcpRest} requests.`,
);
// The event arm's summary lines: its session totals against each arm, and
// idle waiting per hour.
const evLine = (key, label) => {
  const { tokens: t, api: a } = eventSessions[key];
  const cmp = (v) =>
    `${num(v("event"))} (poll ${num(v("shepherd"))}, gh ${num(v("gh"))}, MCP ${num(v("mcp"))})`;
  const api = (f) => cmp((arm) => a[arm][f]);
  const tk = (m) => cmp((arm) => t[arm][m]);
  return `${label}: ${api("graphqlPoints")} GraphQL points, ${api("restCore")} REST requests, ${tk("turns")} turns, ${tk("toolTokens")} tool tokens and ${tk("ite")} ITE`;
};
out(
  `- **Event arm (informational, assumed, not gated).** A background \`pulse engine wait\` with ETag change detectors (#544). ${evLine("pr", "PR session")}. ${evLine("stack", "Stack session")}. Each of its ${num(eventSessions.pr.wakes)} PR-session wakes (${num(eventSessions.stack.wakes)} on a stack) adds a request to read the background start, so it spends more turns and tokens than the blocking poll. The hypothetical hosted webhook proxy spends ${num(eventSessions.pr.api.eventProxy.graphqlPoints)} GraphQL points and ${num(eventSessions.pr.api.eventProxy.restCore)} REST core of the user's token in a PR session (${num(eventSessions.stack.api.eventProxy.graphqlPoints)} and ${num(eventSessions.stack.api.eventProxy.restCore)} on a stack), on the agent's own mutations and reads.`,
);
out(
  `- **Idle waiting, per hour (assumed).** The poll arm's blocking \`--until-terminal\` call (the background mode, and the comparison that counts) spends ${idleHour.shepherd.graphqlPoints} GraphQL points (a reconcile snapshot every ${RECONCILE_MINUTES} minutes; between them ${GRAPHQL_WAIT_DETECTORS} conditional REST detectors per poll answer 304, ${num(idleHour.shepherd.conditional)} in the first hour, when no check is running; entering the wait seeds them once, ${num(idleHour.shepherd.restCore)} REST requests in that hour's total when each detector's resource fits one 100-entry page and more when one does not; a non-READY PR that skips them but whose \`BatchPr\` fits its first page, for example one with a thread holding a reply, spends ${num(idleHour.shepherdNoDetectors.graphqlPoints)} points an hour, and one past a first-page window (more than 20 threads, 100 comments or 100 reviews) more, since each poll also reads the further pages; a READY PR adds one REST mergeability read a poll) and no turn; the bounded foreground \`--timeout 4.5m\` mode, which the Waiting playbook uses for hosts without wake-on-exit, spends ${num(idleHour.shepherdBounded.graphqlPoints)} points (it returns every ${BOUNDED_POLL_SECONDS}s, after ${boundedTicks} ticks) and ${num(idleHour.shepherdBounded.wakes)} wakes (${num(idleHour.shepherdBounded.turns)} turns, ${num(idleHour.shepherdBounded.ite)} ITE). The event arm spends ${idleHour.event.graphqlPoints} points on ${num(idleHour.event.wakes)} reconcile snapshots and no REST (${num(idleHour.event.conditional)} conditional requests, all 304), with ${num(idleHour.event.turns)} turns (${num(idleHour.event.ite)} ITE). The hypothetical proxy spends nothing of the user's token, with the same wakes.`,
);
const TRANSPORT_LABELS = { graphql: "GraphQL", rest: "REST", cloud: "cloud REST" };
const lossCount = (issue) => pendingLosses.filter((l) => l.issue === issue).length;
const accepted = structuralLosses.length
  ? ` ${structuralLosses.length}${pendingLosses.length ? " more" : ""} are accepted as structural, each with its reason: an owner decision or a floor no plan can beat (Accepted structural losses below).`
  : "";
out(
  pendingLosses.length
    ? `- **Losses: ${pendingLosses.length} pending.** pr-shepherd costs more than a baseline on ${pendingLosses.length} gated cells below: ${lossCount(528)} on tokens or turns (#528) and ${lossCount(525)} on the GitHub rate limit (#525). \`bench.mjs --check\` fails until each is fixed or accepted as structural.${accepted}`
    : `- **Losses: none pending.** \`bench.mjs --check\` fails on any loss not accepted as structural.${accepted}`,
);
out();
const lossWhere = (l) =>
  l.where.startsWith("session:") ? `${SESSIONS[l.where.slice(8)]}` : `\`${l.where}\``;
const lossMetric = (l) =>
  `${METRIC_LABELS[l.metric]}${l.transport ? ` (${TRANSPORT_LABELS[l.transport]} transport)` : ""}`;
if (pendingLosses.length) {
  out("### Losses");
  out();
  out(
    'Every session and scenario where pr-shepherd costs strictly more than a baseline, on any gated metric, apart from the accepted structural losses. Token metrics are the same on both transports; rate-limit metrics are listed per transport (GraphQL, standard REST, and REST through the Claude Code cloud proxy). README.md "The gate" has the rules.',
  );
  out();
  out("| where | metric | vs. | pr-shepherd | baseline | change | issue |");
  out("| --- | --- | --- | --- | --- | --- | --- |");
  for (const l of pendingLosses) {
    out(
      `| ${lossWhere(l)} | ${lossMetric(l)} | ${BASELINES[l.baseline]} | ${num(l.ours)} | ${num(l.theirs)} | ${pct(saving(l.theirs, l.ours))} | #${l.issue} |`,
    );
  }
  out();
}
if (structuralLosses.length) {
  out("### Accepted structural losses");
  out();
  out(
    "Losses accepted with a written reason (pending-losses.json `structural`): an owner decision, such as a correctness guard the owner keeps or the decision not to chase both gh and MCP on the rate limit, or a floor no plan can beat. `bench.mjs --check` does not fail on them, but fails when one is no longer a loss.",
  );
  out();
  out("| where | metric | vs. | pr-shepherd | baseline | change | reason |");
  out("| --- | --- | --- | --- | --- | --- | --- |");
  for (const l of structuralLosses) {
    out(
      `| ${lossWhere(l)} | ${lossMetric(l)} | ${BASELINES[l.baseline]} | ${num(l.ours)} | ${num(l.theirs)} | ${pct(saving(l.theirs, l.ours))} | ${structuralKeys.get(lossKey(l)).reason} |`,
    );
  }
  out();
}

for (const [key, title] of Object.entries(SESSIONS)) {
  const { total, summary, split: parts } = sessions[key];
  out(`## ${title}`);
  out();
  out("Weighted sum of the session's scenarios below, one-time setup included.");
  out();
  savingTable(Object.fromEntries(BASELINE_KEYS.map((b) => [b, summary[b].session])));
  out("| arm | tool calls | turns | tool tokens | cost (ITE) | truncated calls |");
  out("| --- | --- | --- | --- | --- | --- |");
  for (const [a, label] of Object.entries({ shepherd: "pr-shepherd", ...BASELINES })) {
    const s = total[a];
    out(
      `| ${label} | ${num(s.calls)} | ${num(s.turns)} | ${num(s.toolTokens)} | ${num(s.ite)} | ${num(s.truncated)} |`,
    );
  }
  out();
  out("### Fixed vs. variable");
  out();
  out(
    "Fixed is setup (skill and playbooks, or MCP tool schemas) plus carrying it in context on every later request. Variable is the steps themselves, with nothing carried.",
  );
  out();
  out("| arm | fixed tokens | fixed ITE | variable tokens | variable ITE | total ITE |");
  out("| --- | --- | --- | --- | --- | --- |");
  for (const [a, label] of Object.entries({ shepherd: "pr-shepherd", ...BASELINES })) {
    const p = parts[a];
    out(
      `| ${label} | ${num(p.fixedTokens)} | ${num(p.fixedIte)} | ${num(p.variableTokens)} | ${num(p.variableIte)} | ${num(p.totalIte)} |`,
    );
  }
  out();
  out("| vs. baseline | fixed ITE | variable tokens | variable ITE | total ITE |");
  out("| --- | --- | --- | --- | --- |");
  for (const [b, label] of Object.entries(BASELINES)) {
    const ours = parts.shepherd;
    const base = parts[b];
    out(
      `| ${label} | ${signed(ours.fixedIte - base.fixedIte)} | ${pct(saving(base.variableTokens, ours.variableTokens))} | ${pct(saving(base.variableIte, ours.variableIte))} | ${pct(saving(base.totalIte, ours.totalIte))} |`,
    );
  }
  out();
}

out("## Scenarios");
out();
out("Each cell is `turns · tool tokens · cost (ITE)`. Saving columns compare cost.");
out();
const cell = (c, gap) =>
  `${c.turns} · ${num(c.toolTokens)} · ${num(c.ite)}${c.truncated ? " ✂" : ""}${gap ? " †" : ""}`;
for (const [key, title] of Object.entries(SESSIONS)) {
  out(`### ${title}`);
  out();
  out("| scenario | weight | pr-shepherd | gh CLI | GitHub MCP | vs. gh | vs. MCP |");
  out("| --- | --- | --- | --- | --- | --- | --- |");
  for (const r of rows.filter((r) => r.session === key)) {
    out(
      `| \`${r.id}\` | ${r.weight} | ${cell(r.shepherd)} | ${cell(r.gh, r.gaps.gh)} | ${cell(r.mcp, r.gaps.mcp)} | ${pct(saving(r.gh.ite, r.shepherd.ite))} | ${pct(saving(r.mcp.ite, r.shepherd.ite))} |`,
    );
  }
  out();
}
out("- ✂ marks a baseline call whose output the host truncated (Bash) or rejected (MCP).");
out(
  "- † marks a baseline that cannot finish the step with its tools. Its cost covers only what it can do.",
);
out("- gh has no setup cost, so its setup saving is n/a.");
out();
for (const r of rows) {
  const gaps = Object.entries(r.gaps).map(([arm, gap]) => ` †${BASELINES[arm]}: ${gap}.`);
  out(`- \`${r.id}\` — ${r.title}. ${r.note}${gaps.join("")}`);
}
out();
out("## GitHub API usage");
out();
out(
  `Rate-limit cost per session, weighted like the token numbers. **Deterministic and assumed**: no GitHub call is made. GraphQL is counted in points, REST in core requests, and the two buckets are separate. pr-shepherd costs come from docs/graphql-usage.md and the REST HTTP-boundary tests; gh costs are the per-call assumptions in README.md, and MCP costs are read from the pinned github-mcp-server source (data/mcp-api-map.json). ${mcpVerificationNote(MCP_API)} The pr-shepherd one-PR tick is cross-checked against live \`--verbose\` apiUsage below.`,
);
out();
out("| session | arm | GraphQL points | REST core requests |");
out("| --- | --- | --- | --- |");
const API_LABELS = {
  shepherd: "pr-shepherd",
  shepherdRest: "pr-shepherd, REST transport",
  shepherdCloud: "pr-shepherd, cloud REST",
  gh: "gh CLI",
  mcp: "GitHub MCP",
};
for (const [key, title] of Object.entries(SESSIONS)) {
  for (const a of API_ARMS) {
    const v = apiSessions[key][a];
    out(`| ${title} | ${API_LABELS[a]} | ${num(v.graphqlPoints)} | ${num(v.restCore)} |`);
  }
}
out();
out("Per scenario, `GraphQL points / REST core requests` for one occurrence.");
out();
out(
  "| scenario | pr-shepherd | pr-shepherd, REST | pr-shepherd, cloud REST | gh CLI | GitHub MCP |",
);
out("| --- | --- | --- | --- | --- | --- |");
for (const r of rows.filter((r) => !r.setup)) {
  const c = (a) => `${num(r.api[a].graphqlPoints)} / ${num(r.api[a].restCore)}`;
  out(
    `| \`${r.id}\` | ${c("shepherd")} | ${c("shepherdRest")} | ${c("shepherdCloud")} | ${c("gh")}${r.gaps.gh ? " †" : ""} | ${c("mcp")}${r.gaps.mcp ? " †" : ""} |`,
  );
}
out();
out(
  `- Waiting on CI costs ${waitPerHour.shepherdGraphql} GraphQL points an hour for pr-shepherd (one fingerprint hit per ${POLL_SECONDS}s poll), about ${waitPerHour.shepherdRest} REST requests an hour on the REST transport (${waitPerHour.shepherdCloud} on cloud REST; ${waitPerHour.shepherdRestIdle} and ${waitPerHour.shepherdCloudIdle} when nothing changes, and ${idleHour.shepherd.graphqlPoints} GraphQL points when no check is running), ${waitPerHour.ghWatchGraphql} points for \`gh pr checks --watch\` at its default ${GH_WATCH_SECONDS}s refresh (60 with \`--interval 60\`), and about ${waitPerHour.mcpRest} REST requests for a one-minute MCP re-check.`,
);
out(
  MCP_API.verified
    ? `- MCP tool costs are read from data/mcp-api-map.json, checked against each tool's handler in ${MCP_API.source} (default configuration: lockdown and IFC labels off).`
    : `- MCP tool costs are read from data/mcp-api-map.json. They have not been re-checked since the pin moved to ${MCP_API.source}.`,
);
out(
  "- The REST-transport column resolves nothing by REST: a thread resolve has no standard REST route, so `apply review` there spends only its replies, and ready-for-review escalates as transport-unsupported.",
);
out(
  "- The cloud REST column is REST through the Claude Code cloud proxy (`CLAUDE_CODE_REMOTE=true`): each PR snapshot also reads `/ccr/review_threads` (one more request per PR per tick, not metered against `core`), and thread resolves and ready-for-review are one CCR POST each (also unmetered: the proxy answers them without rate-limit headers).",
);
out();
out("### Live cross-check");
out();
out(
  `Measured \`apiUsage\` from \`pr-shepherd iterate --verbose\` on ${API_CHECK.pr} (${API_CHECK.date}; ${API_CHECK.prState}), two one-shot ticks per transport from fresh state, against the model; the REST ticks were re-measured on ${API_CHECK.restPr} after REST reads became conditional. A one-shot \`iterate\` skips the fingerprint cache, so each GraphQL tick is a full read; a REST tick still sends its conditional reads, so an unchanged second tick is all 304s. A first tick's model adds its first-look annotation reads.`,
);
out();
out("| transport | tick | action | measured points / requests | model | measured ÷ model |");
out("| --- | --- | --- | --- | --- | --- |");
// The model side comes from lib.mjs, so a changed constant shows up here. A
// one-shot `iterate` never uses the fingerprint cache (only the poll path
// does), so every measured tick is a full read; first-look annotation reads
// are added through annotationBatchApi.
const MODEL_TICK = {
  "full GraphQL tick": SHEPHERD_TICK_API,
  "full REST tick": SHEPHERD_TICK_API_REST,
  "unchanged REST tick": SHEPHERD_WAIT_TICK_API_REST,
};
for (const t of API_CHECK.ticks) {
  const key = t.transport === "rest" ? "restCore" : "graphqlPoints";
  const base = MODEL_TICK[t.model];
  if (base === undefined) throw new Error(`api-usage-check.json: unknown model ${t.model}`);
  const model =
    base[key] + (t.annotationCheckRuns ? annotationBatchApi(t.annotationCheckRuns)[key] : 0);
  out(
    `| ${t.transport} | ${t.tick} (${t.model}) | \`${recordedAction(t.action)}\` | ${num(t[key])} | ${num(model)} | ${model ? (t[key] / model).toFixed(2) : t[key] ? "∞" : "—"} |`,
  );
}
out();
for (const t of API_CHECK.ticks.filter((t) => t.detail))
  out(`- ${t.transport}, ${t.tick}: ${t.detail}.`);
out();
out("## Event arm (informational)");
out();
out(
  'A local session where a background `pr-shepherd wait` replaces the blocking poll: REST change detectors with ETags, a full snapshot only when one changes, and a reconcile snapshot on a timer. The command does not exist yet (#544), and it is not the cloud event mode (`poll.mode`), so **every number here is assumed** (README.md "Event arm"). It is not gated: it adds no loss and removes none.',
);
out();
out(
  "| session | arm | GraphQL points | REST core requests | turns | tool calls | tool tokens | cost (ITE) |",
);
out("| --- | --- | --- | --- | --- | --- | --- | --- |");
const EVENT_LABELS = {
  event: "event",
  eventProxy: "event, hosted webhook proxy (hypothetical)",
  shepherd: "pr-shepherd polling",
  gh: "gh CLI",
  mcp: "GitHub MCP",
};
for (const [key, title] of Object.entries(SESSIONS)) {
  const { tokens: t, api: a } = eventSessions[key];
  for (const arm of EVENT_API_ARMS) {
    const tk = t[arm === "eventProxy" ? "event" : arm];
    out(
      `| ${title} | ${EVENT_LABELS[arm]} | ${num(a[arm].graphqlPoints)} | ${num(a[arm].restCore)} | ${num(tk.turns)} | ${num(tk.calls)} | ${num(tk.toolTokens)} | ${num(tk.ite)} |`,
    );
  }
}
out();
out(
  "Per scenario, `GraphQL points / REST core requests · turns` for one occurrence. The proxy column counts only the user's token; its turns are the event arm's.",
);
out();
out("| scenario | weight | wake | pr-shepherd polling | event | event, proxy |");
out("| --- | --- | --- | --- | --- | --- |");
for (const r of rows.filter((r) => !r.setup)) {
  const c = (a, turns) =>
    `${num(r.api[a].graphqlPoints)} / ${num(r.api[a].restCore)}${turns === undefined ? "" : ` · ${turns}`}`;
  out(
    `| \`${r.id}\` | ${r.weight} | ${r.eventWake} | ${c("shepherd", r.shepherd.turns)} | ${c("event", r.event.turns)} | ${c("eventProxy")} |`,
  );
}
out();
out("An idle hour, while nothing changes:");
out();
out(
  "| arm | GraphQL points | REST core requests | conditional requests (304) | wakes | turns | cost (ITE) |",
);
out("| --- | --- | --- | --- | --- | --- | --- |");
for (const [a, label] of Object.entries({
  shepherd: "pr-shepherd polling, `--until-terminal` (the skill), first hour, seed included",
  shepherdNoDetectors:
    "pr-shepherd polling, `--until-terminal`, without detectors, not READY, one-page reads (e.g. a thread with a reply)",
  shepherdBounded:
    "pr-shepherd polling, bounded foreground `--timeout 4.5m` (hosts without wake-on-exit)",
  event: "event",
  eventProxy: "event, hosted webhook proxy (hypothetical)",
})) {
  const h = idleHour[a];
  out(
    `| ${label} | ${num(h.graphqlPoints)} | ${num(h.restCore)} | ${num(h.conditional)} | ${num(h.wakes)} | ${num(h.turns)} | ${num(h.ite)} |`,
  );
}
out();
out(
  `- pr-shepherd's GraphQL poll runs its ${GRAPHQL_WAIT_DETECTORS} detectors only on an idle single-PR report whose fingerprint is complete: not READY, not queued, nothing to act on, no check running, a merge status GraphQL itself settled (not one a REST mergeability refresh filled in), no stack, \`poll.reconcile-seconds\` above 0, at most 20 threads with none holding more than one comment, at most 100 comments and 100 reviews, and complete check-suite and rules pages. Otherwise each poll reads \`BatchPr\`: 1 point while the PR fits its first page (the row without detectors), more past a first-page window, plus one REST mergeability read a poll while GraphQL leaves the merge status UNKNOWN or the PR is READY (the row without detectors is a non-READY PR). Entering an idle wait seeds the detectors once: ${GRAPHQL_DETECTOR_SEED.restCore} REST core requests (every detector a 200 on a cold cache, when each resource fits one 100-entry page; another page is another request) beside a ${GRAPHQL_DETECTOR_SEED.graphqlPoints}-point \`BatchPr\` read. No scenario's change ends a detector-eligible wait (the PR is READY before each one, or \`ci-wait\` has checks running), so no scenario charges them.`,
);
out(
  `- Wakes: \`change\` is a detector change, \`timer\` an elapsed \`nextCheck\` (here the ready delay), \`none\` a step the wait handles in process, as the poll does. Each wake costs one more request than the poll arm, which reads the background start's acknowledgement.`,
);
out(
  `- Detectors: ${EVENT_DETECTORS.length} conditional REST reads per PR every ${DETECTOR_POLL_SECONDS}s (${EVENT_DETECTORS.map((d) => `\`${d}\``).join(", ")}). A 304 costs no primary rate limit, only latency; a 200 is one REST core request. A change wakes the agent with one full snapshot, at the poll arm's GraphQL tick cost with no fingerprint miss.`,
);
out(
  `- Reconcile: a full snapshot ${RECONCILE_MINUTES} minutes after the last one, which wakes the agent. No modeled wait is that long, so the sessions have none; the idle hour has ${num(reconcilesPerHour)}.`,
);
out(
  "- The proxy row moves every pr-shepherd snapshot (detectors, change ticks, reconciles, and their log and annotation reads) to a hosted proxy's own token. The agent's mutations, merges, `apply review` reads and its own `gh` reads still count against the user.",
);
out();
out("## Realism sweep");
out();
out(
  "The gated model above is deliberately simple: a 30k-token base context, a 1.25× cache write, and output priced only for the commands each turn emits. This sweep re-scores both sessions under settings closer to a real Claude Code session, with the same scenarios and weights. Claude Code writes its prompt cache with a one-hour lifetime, priced at 2× an uncached input token. Sonnet 5.5 outcome-eval traces averaged about 190 output tokens per turn on both arms, prose and thinking included ([HISTORY](../HISTORY.md#2026-11-12-output-and-spend-in-the-outcome-eval-traces)). A mid-PR session carries 40k to 100k tokens of context. Rows without an expiry assume a warm cache. A wait over an hour expires it, and the next request re-writes the context; the expiry rows charge every arm one re-write of the base context. Each cell is pr-shepherd's change in cost (ITE) against the baseline.",
);
out();
out(
  "| setting | base context | cache write | output per turn | PR session vs. gh / MCP | stack session vs. gh / MCP |",
);
out("| --- | --- | --- | --- | --- | --- |");
for (const v of REALISM_VARIANTS) {
  const r = realism[v.id];
  out(
    `| ${v.label} | ${num(v.model.baseContextTokens)} | ${v.model.cacheWriteMultiplier}× | ${num(v.model.outputTokensPerTurn)} | ${pct(r.pr.gh)} / ${pct(r.pr.mcp)} | ${pct(r.stack.gh)} / ${pct(r.stack.mcp)} |`,
  );
}
out();
out(
  `The PR session's saving vs. gh is concentrated in a few steps. Under the central setting, dropping its largest contributors one at a time (each step's weighted gh cost minus pr-shepherd's):`,
);
out();
out("| without | PR session vs. gh | vs. MCP |");
out("| --- | --- | --- |");
for (const d of realismDrops) {
  out(
    `| ${d.ids.length ? d.ids.map((id) => `\`${id}\``).join(", ") : "nothing"} | ${pct(d.saving.gh)} | ${pct(d.saving.mcp)} |`,
  );
}
out();
out("## gh watch interval sensitivity");
out();
out(
  `\`ci-wait\` models \`gh pr checks --watch\` at its default ${GH_WATCH_SECONDS}s refresh: of 599 \`--watch\` calls in the maintainer's agent transcripts (2026-11-15), 17 set \`--interval\`. A frugal agent that passes \`--interval 60\` ties pr-shepherd's 60s poll. Each refresh costs 1 GraphQL point and reprints the check table. Only the PR session waits on \`gh --watch\`.`,
);
out();
out(
  "| gh refresh | PR session gh GraphQL points | PR session cost vs. gh: gated / central / conservative |",
);
out("| --- | --- | --- |");
for (const v of GH_WATCH_VARIANTS) {
  const label =
    v.ghWatchSeconds === GH_WATCH_SECONDS
      ? `${v.ghWatchSeconds}s (default, used)`
      : `${v.ghWatchSeconds}s (\`--interval ${v.ghWatchSeconds}\`)`;
  out(
    `| ${label} | ${num(v.gated.ghPoints)} | ${pct(v.gated.gh)} / ${pct(v.central.gh)} / ${pct(v.conservative.gh)} |`,
  );
}
out();
out("## Baseline strategy sensitivity");
out();
out(
  "A baseline either fires every read in its first turn (parallel) or reads the PR's state first and the rest in the next turn, stopping when the PR is terminal (state first). Each baseline takes the cheaper strategy for every step; the table shows each pure strategy's session cost (ITE) and what the report used. Stack steps always read in parallel.",
);
out();
out("| session | strategy | pr-shepherd | gh CLI | GitHub MCP |");
out("| --- | --- | --- | --- | --- |");
for (const [key, title] of Object.entries(SESSIONS)) {
  for (const st of STRATEGIES) {
    const t = strategyTotals[key][st];
    out(`| ${title} | ${st} | ${num(t.shepherd)} | ${num(t.gh)} | ${num(t.mcp)} |`);
  }
  const t = sessions[key].total;
  out(`| ${title} | used | ${num(t.shepherd.ite)} | ${num(t.gh.ite)} | ${num(t.mcp.ite)} |`);
}
out();
const pickedSF = rows.filter((r) => r.stateFirst.gh || r.stateFirst.mcp);
out(
  `- State first was cheaper for ${pickedSF.map((r) => `\`${r.id}\` (${[r.stateFirst.gh && "gh", r.stateFirst.mcp && "MCP"].filter(Boolean).join(", ")})`).join(", ") || "no step"}.`,
);
out();
out("## Sensitivity: measured characters per token");
out();
if (!cptMeasured)
  out(
    "Not measured: `data/real-sessions.json` has too few clean samples for a ratio, so every step keeps the model's.",
  );
else {
  out(
    `The model counts ${MODEL.charsPerToken} characters per token for every arm. The real sessions below measured pr-shepherd's output at ${MEASURED_CPT.shepherd} and tool output overall at ${MEASURED_CPT.baseline}: pr-shepherd's output is denser. Here every step's tool results are re-scored per call: pr-shepherd's own results at ${MEASURED_CPT.shepherd}, and every other result at ${MEASURED_CPT.baseline}, including the gh logs and skill reads in pr-shepherd's arm, which are not pr-shepherd output; commands and tool schemas, which the fits did not measure, keep ${MODEL.charsPerToken}. MCP's ratio is unmeasured (no real session used it), so it takes the overall one. Turns and calls do not depend on the ratio. A denser ratio also pushes more MCP results past the host's ${num(MODEL.mcpOutputCapTokens)}-token cap, where they are rejected: MCP's cost can fall while it finishes less of the step. Only the ratio changes: the fits' per-result intercept (wrapper and harness reminders) is left out, as the model leaves it out.${baselinesNeverFewerCalls ? " Every baseline makes at least as many calls as pr-shepherd on every step, so the intercept would only add to the baselines' cost." : ""}`,
  );
  out();
  const cptExcluded = BASELINE_KEYS.flatMap((b) => {
    const ids = rows.filter((_, i) => cptIncomplete[b].has(i)).map((r) => `\`${r.id}\``);
    return ids.length ? [`vs. ${BASELINES[b]}, ${ids.join(", ")}`] : [];
  });
  if (cptExcluded.length) {
    out(
      "An arm that gains a truncated or rejected call at the measured ratios no longer finishes that step. Each comparison below and its verdicts leave out, on both sides, the steps where pr-shepherd or that baseline does, and the setup loads only those steps trigger:",
    );
    out();
    for (const line of cptExcluded) out(`- ${line}`);
    out();
  }
  out("| session | metric | vs. | characters per token | pr-shepherd | baseline | saving |");
  out("| --- | --- | --- | --- | --- | --- | --- |");
  for (const [key, title] of Object.entries(SESSIONS))
    for (const m of ["ite", "toolTokens"])
      for (const b of ["gh", "mcp"])
        for (const [label, s] of [
          [`${MODEL.charsPerToken} for every arm`, cptCompare[b].baseSessions[key]],
          [
            `${MEASURED_CPT.shepherd} / ${MEASURED_CPT.baseline}${b === "mcp" ? " (unmeasured)" : ""}`,
            cptCompare[b].measuredSessions[key],
          ],
        ]) {
          const t = s.total;
          out(
            `| ${title} | ${METRIC_LABELS[m]} | ${BASELINES[b]} | ${label} | ${num(t.shepherd[m])} | ${num(t[b][m])} | ${pct(saving(t[b][m], t.shepherd[m]))} |`,
          );
        }
  out();
  if (cptFlips.length) {
    out(
      "Verdicts, per session and per scenario, that flip to a loss at the measured ratios. They are gated like any other loss, under `chars-per-token:` in `pending-losses.json`:",
    );
    out();
    for (const l of cptFlips)
      out(
        `- ${l.where.slice("chars-per-token:".length)}: ${METRIC_LABELS[l.metric]} vs. ${BASELINES[l.baseline]}, ${num(l.ours)} vs. ${num(l.theirs)} (#${l.issue})`,
      );
  } else out("No session or scenario verdict flips at the measured ratios.");
}
out();
for (const line of realSessionsSection()) out(line);

out("## Model");
out();
out(`- Tokens: ${MODEL.charsPerToken} characters per token for every arm.`);
out(
  calibration
    ? `- Calibration (\`analyze.mjs --calibrate\`, ${calibration.source}): measured ${calibration.charsPerToken} characters per token against the assumed ${MODEL.charsPerToken}.`
    : "- Calibration: none recorded. Run `node evals/analyze.mjs --calibrate <results dir> --write` after a live eval run to compare measured tokens with the assumed ratio.",
);
out(`- Base context replayed each turn: ${num(MODEL.baseContextTokens)} tokens.`);
out(
  `- \`BatchPr\` supplements are charged where the scenario's state triggers them. \`CheckRunAnnotationsBatch\` is ${annotationBatchApi(2).graphqlPoints} point per 20 uncached check runs with more than one annotation (${annotationBatchApi(1).restCore} annotation read per annotated check run on REST), in \`check-annotations\`; a run with one annotation, as in \`failing-check\`, costs ${annotationBatchApi(1, 1).graphqlPoints} GraphQL points. The READY-receipt sibling keeps the elapsed-ready-delay tick in \`merge\` and \`merge-queue\` at ${SHEPHERD_RECEIPT_TICK_API.graphqlPoints} point. \`BaseBehind\` (${BASE_BEHIND_GRAPHQL} point whenever the base tip or head moves while a required status context is unreported) matches no scenario's state, so none is charged it.`,
);
out(
  `- The REST column is standard REST (no Claude Code cloud proxy): ready-for-review and thread resolves are unsupported there. Every REST read is conditional, so an unchanged poll tick is all 304s (${SHEPHERD_WAIT_TICK_API_REST.restCore} requests) and a poll while CI runs re-charges the reads that changed, ${CI_POLL_CHANGED_READS} on average (measured); the tick on which CI settles re-charges the ${CI_SETTLE_CHANGED_READS} reads CI moves (plus the READY mergeability refresh when it settles to READY, or the job list, job log and annotation reads when a check fails), and a base push that makes the PR conflict re-charges ${CONFLICT_CHANGED_READS}; any other changed tick is charged as a full ${SHEPHERD_TICK_API_REST.restCore}-request read, an upper bound.`,
);
out(
  `- The cloud REST column is the same REST path through the Claude Code cloud proxy: ${SHEPHERD_TICK_API_CLOUD.restCore} requests per changed one-PR tick and ${SHEPHERD_WAIT_TICK_API_CLOUD.restCore} per unchanged one, the same as standard REST: the extra \`/ccr/review_threads\` read on every tick carries no ETag but is not metered against \`core\` (observed in a cloud run). A changed stack tick is 6 + 12 per layer and an unchanged one 0, a transcript read before replies is 4 requests, and each thread resolve and ready-for-review is one CCR POST (also unmetered: the proxy answers them without rate-limit headers, observed in cloud run #566).`,
);
out(
  `- Price ratios to one uncached input token: cache read ${MODEL.cacheReadMultiplier}, cache write ${MODEL.cacheWriteMultiplier}, output ${MODEL.outputMultiplier}.`,
);
out(
  "- Prompt cache: always warm. Every turn re-reads the carried context at the cache-read price; no wait expires it. The cache lives 5 minutes or more, so a wait longer than that (a blocking `gh pr checks --watch`, a ready-delay) can re-write the whole context at the cache-write price on any arm. That is not charged.",
);
out(
  "- Thinking tokens: none, on every arm, in the gated model: a turn is charged only for the commands it emits. Sonnet 5.5 outcome-eval traces show about 190 output tokens per turn on both arms, thinking included, and slightly more thinking with the plugin; the Realism sweep charges that.",
);
out(
  `- Host output caps: Bash ${num(MODEL.bashOutputCapChars)} characters, MCP ${num(MODEL.mcpOutputCapTokens)} tokens.`,
);
out(
  `- Eager GitHub MCP toolset: ${schemas.eagerToolCount} tools, ${num(eagerTokens)} tokens per request (${schemas.source}).`,
);
out();

writeFileSync(join(TOKENS_DIR, "REPORT.md"), `${lines.join("\n")}\n`);
console.log(`wrote ${join(TOKENS_DIR, "REPORT.md")}`);

// The README headline is rewritten from the same numbers, so it cannot drift.
const README = join(TOKENS_DIR, "README.md");
const START = "<!-- bench:headline:start -->";
const END = "<!-- bench:headline:end -->";
const readme = readFileSync(README, "utf8");
const [from, to] = [readme.indexOf(START), readme.indexOf(END)];
if (from < 0 || to < from) throw new Error(`README.md needs ${START} and ${END} markers`);
writeFileSync(
  README,
  `${readme.slice(0, from + START.length)}\n\n${headline.join("\n")}\n\n${readme.slice(to)}`,
);
