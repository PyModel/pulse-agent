import {
  NO_API,
  SHEPHERD_TICK_API_REST,
  SHEPHERD_TICK_API_CLOUD,
  fixtureInput,
  fixtureState,
  gql,
  rest,
  stackTickApi,
  stackWarmTickApi,
  stackTickApiRest,
  stackTickApiCloud,
  stackWaitTickApiRest,
  stackWaitTickApiCloud,
  mcpPrList,
  mcpGet,
  snapshot,
} from "./lib.mjs";
import {
  CI_MINUTES,
  APPLY_MERGE_REST,
  shepherdMerge,
  ghObserve,
  mcpCall,
  mcpObserve,
} from "./scenario-arms.mjs";

// A stack poll sleeps poll.interval-seconds × poll.stack-interval-factor (60s × 2).
const STACK_POLL_SECONDS = 120;

// --- native stacks ------------------------------------------------------------
//
// A stack tick asks: which layers need work, and is the stack mergeable?
// pr-shepherd answers with one overview. The gh baseline finds the stack with
// GitHub's native `GET /repos/{owner}/{repo}/stacks?pull_request=N` endpoint,
// then reads every open layer in full. The GitHub MCP server has no stack
// tool, so the MCP baseline walks the branch chain (`list_pull_requests` by
// head down, by base up, one layer per call) before its reads.
//
// Each open layer's GitHub content comes from the single-PR fixture that
// matches its row: a conflicting layer reads like fixture 27, a layer with
// review work like fixture 16, a queued layer like fixture 66, any other open
// layer like the clean fixture 64. Where pr-shepherd routes a layer to a
// one-PR session, that session's first tick reads the same fixture, rewritten
// for the layer's repository, number, head and branch, so both arms pay for
// the same per-layer read.

const STACK_REPO = (layer) => layer.repo ?? "owner/repo";

function layerFixture(layer) {
  if (layer.state !== "OPEN") return null;
  if (layer.reasons?.includes("merge-conflicts")) return "27-triage-conflicts";
  if (layer.reasons?.includes("review-work")) return "16-triage-review-thread";
  if (layer.reasons?.includes("already-in-merge-queue")) return "66-wait-merge-queue-active";
  return "64-merge-ready-delay-elapsed";
}

function layerState(layer) {
  return {
    ...fixtureState(layerFixture(layer)),
    repo: STACK_REPO(layer),
    number: layer.pr,
    headRefName: layer.headRefName,
    headRefOid: layer.headRefOid,
    baseRefName: layer.baseRefName,
  };
}

/** A single-PR snapshot rewritten for a stack layer. */
function layerSnapshot(layer) {
  const fixture = layerFixture(layer);
  const state = fixtureState(fixture);
  return snapshot(fixture)
    .replaceAll("owner/repo", STACK_REPO(layer))
    .replaceAll("/pull/42", `/pull/${layer.pr}`)
    .replaceAll("PR #42", `PR #${layer.pr}`)
    .replaceAll(`\`${state.baseRefName}\``, `\`${layer.baseRefName}\``)
    .replaceAll(state.headRefOid, layer.headRefOid);
}

/** Load a stack fixture: its layers bottom to top, the anchor, the stack number. */
function stackFixture(name) {
  const summary = fixtureInput(name).aggregateSummary;
  const layers = [...summary.prs].sort((a, b) => a.stack.position - b.stack.position);
  const anchor = layers.findIndex((l) => l.pr === summary.selection.anchor);
  return { layers, anchor, number: summary.selection.stackNumber };
}

/** One call to GitHub's native stack endpoint, projected with --jq, returns every layer in order. */
function ghDiscover(layers, anchor, number) {
  const a = layers[anchor];
  const repo = STACK_REPO(a);
  return [
    {
      phase: 1,
      via: "bash",
      cmd: `gh api "repos/${repo}/stacks?pull_request=${a.pr}" --jq '.[] | {number, base: .base.ref, pull_requests: [.pull_requests[] | {number, state, merged_at, head: .head.ref, sha: .head.sha}]}'`,
      out: JSON.stringify({
        number,
        base: layers[0].stack?.baseRefName ?? "main",
        pull_requests: layers.map((l) => ({
          number: l.pr,
          state: l.state === "OPEN" ? "open" : "closed",
          merged_at: l.state === "MERGED" ? "2026-10-02T12:00:00Z" : null,
          head: l.headRefName,
          sha: l.headRefOid,
        })),
      }),
    },
  ];
}

/** MCP has no stack tool: walk the branch chain from the anchor. */
function mcpDiscover(layers, anchor) {
  const a = layers[anchor];
  const repo = STACK_REPO(a);
  const list = (phase, filter, found) =>
    mcpCall(
      phase,
      "list_pull_requests",
      { ...filter, state: "all", fields: ["number", "title", "state", "head", "base"] },
      mcpPrList(found),
      repo,
    );
  const calls = [
    mcpCall(
      1,
      "pull_request_read",
      { method: "get", pullNumber: a.pr },
      mcpGet(layerState(a)),
      repo,
    ),
  ];
  // Down: stop once a layer's base is the trunk.
  for (let i = anchor - 1, phase = 2; i >= 0; i--, phase++) {
    calls.push(
      list(phase, { head: `${repo.split("/")[0]}:${layers[i + 1].baseRefName}` }, [layers[i]]),
    );
    if (layers[i].baseRefName === "main") break;
  }
  // Up: the last call finds nothing above the top layer.
  for (let i = anchor + 1, phase = 2; i <= layers.length; i++, phase++) {
    calls.push(list(phase, { base: layers[i - 1].headRefName }, layers.slice(i, i + 1)));
  }
  return calls;
}

const lastPhase = (calls) => Math.max(...calls.map((c) => c.phase));
const openLayers = (layers) => layers.filter((l) => l.state === "OPEN");

/** Discovery, then every open layer read in full, in parallel. */
function stackBaselines(name) {
  const { layers, anchor, number } = stackFixture(name);
  const gh = ghDiscover(layers, anchor, number);
  const mcp = mcpDiscover(layers, anchor);
  const ghRead = lastPhase(gh) + 1;
  const mcpRead = lastPhase(mcp) + 1;
  for (const l of openLayers(layers)) {
    gh.push(...ghObserve(layerState(l), ghRead));
    // MCP discovery already read the anchor's PR details.
    const reads = mcpObserve(layerState(l), mcpRead);
    mcp.push(...(l === layers[anchor] ? reads.filter((c) => !c.cmd.includes('"get"')) : reads));
  }
  return { layers, anchor, number, gh, mcp };
}

/** Fixture 87's all-merged stack overview, renumbered for another two-layer stack. */
function settledOverview(layers, number) {
  const [lower, upper] = layers;
  return snapshot("87-aggregate-stack-all-terminal")
    .replace("stack #7", `stack #${number}`)
    .replaceAll("PR #44", `PR #${upper.pr}`)
    .replaceAll("PR #43", `PR #${lower.pr}`)
    .replaceAll("/pull/44", `/pull/${upper.pr}`)
    .replaceAll("/pull/43", `/pull/${lower.pr}`);
}

/**
 * A routed layer's first one-PR tick. On GraphQL it is free: the stack tick
 * that routed it already read the layer and handed that read off, so the tick
 * sends no request (src/github/graphql-stack-handoff-cost.test.mts). The stack
 * tick pays for the handoff with one `StackHandoffCheckRuns` read per 100 check
 * runs on the routed layers, 1 point each; one page is assumed, since the
 * fixture records no check counts. Later ticks read `BatchPr`, the ordinary
 * 1 point (src/github/graphql-stack-tick-cost.test.mts).
 * REST's snapshot also reads the stack itself, then loads the trunk's branch
 * summary, branch rules and a compare, and the stack topology (the stack list
 * and stack read twice, each layer's pull and the viewer). The topology reads
 * are conditional and share the layer's ETag cache, so on a cold cache only
 * the other layers' pulls are charged (stackSize - 1); the rest replay the
 * snapshot's validators (src/github/rest-stack-layer-tick-cost.test.mts).
 * Sources: src/github/merge-target-rules.mts,
 * src/commands/iterate/stale-ancestry.mts, src/github/rest-stack-read.mts.
 */
const ROUTED_LAYER_EXTRA_READS = (stackSize) => 1 + 3 + (stackSize - 1);
const HANDOFF_CHECK_RUNS_POINTS = 1;
const routedLayerTickApi = (stackSize) => ({
  api: gql(0),
  apiRest: rest(SHEPHERD_TICK_API_REST.restCore + ROUTED_LAYER_EXTRA_READS(stackSize)),
  // Cloud REST: the same reads on top of the cloud snapshot.
  apiCloud: rest(SHEPHERD_TICK_API_CLOUD.restCore + ROUTED_LAYER_EXTRA_READS(stackSize)),
});

const stackCmd = (anchorPr, repo, flags = "") =>
  `pulse engine stack '${repo}#${anchorPr}' --until-terminal${flags}`;

export const STACK_SCENARIOS = [
  {
    id: "stack-work",
    session: "stack",
    weight: 2,
    title: "Six-layer stack: two merged parents, four owned layers with work",
    note: "Fixture 130, from a real vouchington stack. Shepherd's overview routes four one-PR sessions, whose first ticks are counted here. MCP's branch walk stops at #2534, whose base is the trunk, and never sees the merged #2509, which needs no work.",
    arms() {
      const name = "130-aggregate-stack-merged-parent-work";
      const { layers, anchor, gh, mcp } = stackBaselines(name);
      const repo = STACK_REPO(layers[anchor]);
      const routed = openLayers(layers).filter((l) => l.owned && l.action !== "cancel");
      return {
        shepherd: [
          {
            phase: 1,
            via: "bash",
            cmd: stackCmd(layers[anchor].pr, repo),
            out: snapshot(name),
            api: gql(stackTickApi(layers.length).graphqlPoints + HANDOFF_CHECK_RUNS_POINTS),
            apiRest: stackTickApiRest(layers.length),
            apiCloud: stackTickApiCloud(layers.length),
          },
          ...routed.map((l) => ({
            phase: 2,
            via: "bash",
            cmd: `pulse engine https://github.com/${repo}/pull/${l.pr} --until-terminal`,
            out: layerSnapshot(l),
            ...routedLayerTickApi(layers.length),
          })),
        ],
        // Assumed: one changed endpoint per layer it routes.
        event: { wake: "change", detectors: routed.length },
        gh,
        mcp,
      };
    },
  },

  {
    id: "stack-queue-wait",
    session: "stack",
    weight: 1,
    title: `Two-layer stack: wait out a ${CI_MINUTES}-minute merge queue`,
    note: `Fixture 98. With --until-terminal, shepherd's stack poll ignores its timeout and blocks until the queue settles, printing one stderr line per ${STACK_POLL_SECONDS}s tick; it returns once both layers merge, with the settled overview (fixture 87's all-terminal output, renumbered). gh finds the stack, reads both layers once, then re-checks queue state at the same ${STACK_POLL_SECONDS}s cadence with one GraphQL query. MCP cannot see queue state at all, so it stops after its reads.`,
    gaps: { mcp: "cannot see merge-queue membership" },
    arms() {
      const name = "98-aggregate-stack-merge-queue";
      const { layers, anchor, number, gh, mcp } = stackBaselines(name);
      const repo = STACK_REPO(layers[anchor]);
      const [owner, repoName] = repo.split("/");
      const ticks = Math.ceil((CI_MINUTES * 60) / STACK_POLL_SECONDS);
      // Baselines re-check at shepherd's own stack cadence.
      const polls = ticks;
      // poll-summary.mts: one stderr line per tick, every layer's action.
      const stderr = Array.from(
        { length: ticks },
        (_, i) =>
          `[aggregate poll tick ${i + 1} / +${i * STACK_POLL_SECONDS}s] ${layers.map((l) => `#${l.pr} WAIT`).join(", ")}\n`,
      ).join("");
      const fields = layers
        .map(
          (l, i) =>
            `l${i}: pullRequest(number: ${l.pr}) { state mergeQueueEntry { position state } }`,
        )
        .join(" ");
      const queueState = (settled) =>
        JSON.stringify({
          data: {
            repository: Object.fromEntries(
              layers.map((l, i) => [
                `l${i}`,
                settled
                  ? { state: "MERGED", mergeQueueEntry: null }
                  : { state: "OPEN", mergeQueueEntry: { position: i + 1, state: "QUEUED" } },
              ]),
            ),
          },
        });
      const ghStart = lastPhase(gh) + 1;
      return {
        shepherd: [
          {
            phase: 1,
            via: "bash",
            cmd: stackCmd(layers[anchor].pr, repo, " --merge"),
            out: `${stderr}${settledOverview(layers, number)}`,
            // The initial stack tick.
            api: stackTickApi(layers.length),
            apiRest: stackTickApiRest(layers.length),
            apiCloud: stackTickApiCloud(layers.length),
          },
          {
            phase: 1,
            via: "bash",
            cmd: "",
            out: "",
            continues: true,
            // Stack ticks have no fingerprint shortcut. Only the anchor's first
            // tick reads an unsized 4-entry page; later ticks size PollStackSummary
            // from the stored stack size (docs/graphql-usage.md). After the initial tick
            // come the remaining WAIT ticks and the tick that sees the queue settle.
            // REST reads are conditional: the queue's CI runs on the merge group,
            // not the layers' heads, so the WAIT ticks are all 304 (cloud still
            // sends each layer's unmetered CCR thread read) and only the settling tick,
            // charged as a full read, sees the merged pulls.
            api: gql(ticks * stackWarmTickApi(layers.length).graphqlPoints),
            apiRest: rest(
              (ticks - 1) * stackWaitTickApiRest(layers.length).restCore +
                stackTickApiRest(layers.length).restCore,
            ),
            apiCloud: rest(
              (ticks - 1) * stackWaitTickApiCloud(layers.length).restCore +
                stackTickApiCloud(layers.length).restCore,
            ),
          },
        ],
        // No stack ticks while the queue runs: each layer's pull turns merged
        // (a 200 each), and the wake's one stack snapshot reads the settled
        // stack. The wait prints no per-tick lines.
        event: {
          wake: "change",
          detectors: layers.length,
          out: settledOverview(layers, number),
          tail: { api: NO_API },
        },
        gh: [
          ...gh,
          ...Array.from({ length: polls }, (_, i) => ({
            phase: ghStart + i,
            via: "bash",
            cmd: `sleep ${STACK_POLL_SECONDS} && gh api graphql -f query='query { repository(owner: "${owner}", name: "${repoName}") { ${fields} } }'`,
            // The last re-check sees both layers merged.
            out: queueState(i === polls - 1),
          })),
        ],
        // MCP can see neither queue membership nor a settled queue, so it
        // stops once its reads establish the gap.
        mcp,
      };
    },
  },

  {
    id: "stack-merge",
    session: "stack",
    weight: 1,
    title: "Merge a ready two-layer stack",
    note: "Fixture 97. A native stack cannot merge through the synchronous merge endpoints. Shepherd prints one SHA-pinned `apply merge --expected-stack`, which runs over REST even from a GraphQL session. It calls the asynchronous `merge-async` endpoint on the top layer, which takes the open downstack with it, and Shepherd resumes the result. The baseline `gh` arm reaches the same endpoint with `gh stack merge`; the request cost of the printed command is approximated. The GitHub MCP server has no asynchronous merge tool.",
    gaps: { mcp: "cannot merge a native stack" },
    arms() {
      const name = "97-aggregate-stack-full-merge";
      const { layers, anchor, gh, mcp } = stackBaselines(name);
      const repo = STACK_REPO(layers[anchor]);
      const upper = layers[layers.length - 1];
      const uuid = "0b9f3c3e-6d1a-4c55-9a0e-2f4b8d7c1a42";
      const p = lastPhase(gh) + 1;
      return {
        shepherd: [
          {
            phase: 1,
            via: "bash",
            cmd: stackCmd(layers[anchor].pr, repo, " --merge"),
            out: snapshot(name),
            api: stackTickApi(layers.length),
            apiRest: stackTickApiRest(layers.length),
            apiCloud: stackTickApiCloud(layers.length),
          },
          {
            ...shepherdMerge(
              `pulse engine apply merge https://github.com/${repo}/pull/${upper.pr} --require-sha ${upper.headRefOid} --merge-action default --expected-stack '${JSON.stringify({ number: 35, baseRefName: "main", prefix: layers.map((l) => ({ pr: l.pr, headRefName: l.headRefName, headRefOid: l.headRefOid, baseRefName: l.baseRefName })) })}' --transport rest`,
              // Approximate: the merged result of the resumed request. The command always runs over
              // REST; on the REST tick variant its stack reads share the tick's ETag cache, so only
              // the write is charged. The GraphQL default does not model the cold REST reads.
              `PR: ${repo}#${upper.pr}\nstatus: merged\n- message: Pull request merged`,
            ),
            api: rest(APPLY_MERGE_REST),
          },
        ],
        // nextCheck: the ready delay elapsed.
        event: { wake: "timer", detectors: 0 },
        gh: [
          ...gh,
          {
            phase: p,
            via: "bash",
            cmd: `gh api -X PUT repos/${repo}/pulls/${upper.pr}/merge-async -f sha=${upper.headRefOid} -f merge_method=squash`,
            out: JSON.stringify({
              status: "pending",
              details: {
                message: "Merge request accepted",
                uuid,
                merge_method: "squash",
                merge_action: "default",
                expected_head_sha: upper.headRefOid,
              },
            }),
          },
          {
            phase: p + 1,
            via: "bash",
            cmd: `sleep 30 && gh api repos/${repo}/pulls/${upper.pr}/merge-async/${uuid}`,
            out: JSON.stringify({
              status: "merged",
              details: { message: "Pull request merged", sha: "f".repeat(40) },
            }),
          },
        ],
        mcp,
      };
    },
  },
];
