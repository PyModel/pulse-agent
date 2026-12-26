import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { MODEL, recordedAction } from "./lib.mjs";

// --- extraction: debug logs -------------------------------------------------------

const ENTRY =
  /^(## \d{4}-\d\d-\d\dT\S+ — pr-shepherd |### #\d+ (GraphQL|REST) (request|response) — |### Output \()/;
const secs = (iso) => Date.parse(iso) / 1000;
/** A gap this long between two snapshot reads starts a new poll tick. */
const TICK_GAP_SECONDS = 30;
/** An invocation with no log entry for this long has exited. */
const IDLE_SECONDS = 150;
/**
 * A tick's snapshot reads: GraphQL's, or REST's pull read, which every REST
 * tick starts with. In GraphQL mode the REST pull read is a READY tick's
 * mergeability refresh, inside that tick's group.
 */
const SNAPSHOT_OPS = new Set(["BatchPr", "PrFingerprint", "RestPull"]);
/** Mutation requests: GitHub reports no query cost for them. */
export const MUTATION_OPS = new Set(["BulkApply", "UpdatePrBody", "MarkPrReady"]);

const prOfArgs = (args) => Number(args.match(/(?:\/pull\/|^|\s)(\d+)(?=\s|$)/)?.[1]) || null;
const kindOfArgs = (args) =>
  /^apply review\b/.test(args)
    ? "review"
    : /^apply journal\b/.test(args)
      ? "journal"
      : /^(iterate\s+)?(\S+\/pull\/)?\d+\b/.test(args)
        ? "poll"
        : "other";
const idCount = (args, flag) =>
  args
    .match(new RegExp(`--${flag}(?:=|\\s+)(\\S+)`))?.[1]
    .split(",")
    .filter(Boolean).length ?? 0;

function logEntries(text) {
  const entries = [];
  let cur = null;
  for (const line of text.split("\n")) {
    if (ENTRY.test(line)) {
      cur = { head: line, body: [] };
      entries.push(cur);
    } else if (cur) cur.body.push(line);
  }
  return entries;
}

/**
 * Parse one debug log into invocations. Concurrent invocations interleave in
 * one file and each numbers its requests from #1, so a request goes to the open
 * invocation whose next number it is, preferring the PR its variables name.
 * Ambiguous picks are counted in `heuristic`.
 */
function parseLog(text, scope, stats, until = Infinity) {
  const invs = [];
  // Entries past the cutoff are still parsed (they correlate and close
  // invocations) but add nothing to an invocation's record.
  const ambiguous = (t) => {
    if (t <= until) stats.heuristic++;
  };
  const touch = (inv, t) => {
    inv.last = t;
    if (t <= until) inv.lastCounted = t;
  };
  const headPr = new Map();
  const open = (t) => invs.filter((i) => !i.closed && t - i.last <= IDLE_SECONDS);
  const pick = (cands, pr, k, t) => {
    let c = cands.filter((i) => i.nextK === k);
    if (pr) {
      const same = c.filter((i) => i.pr === pr);
      if (same.length) c = same;
      else {
        const any = cands.filter((i) => i.pr === pr);
        if (any.length) {
          ambiguous(t);
          c = any;
        }
      }
    }
    if (c.length > 1) ambiguous(t);
    return c.sort((a, b) => b.last - a.last)[0] ?? null;
  };
  for (const e of logEntries(text)) {
    const body = e.body.join("\n");
    let m;
    if ((m = e.head.match(/^## (\S+) — pr-shepherd (.*)$/))) {
      const t = secs(m[1]);
      invs.push({
        t,
        last: t,
        lastCounted: t,
        args: m[2],
        pr: prOfArgs(m[2]),
        kind: kindOfArgs(m[2]),
        nextK: 1,
        pending: new Map(),
        reqs: [],
        outs: [],
      });
    } else if ((m = e.head.match(/^### #(\d+) (GraphQL|REST) request — (\S+) (\S+) · (\S+)$/))) {
      const k = Number(m[1]);
      const t = secs(m[5]);
      const op =
        body.match(/^operation: `(\w+)`/m)?.[1] ??
        (m[2] !== "REST"
          ? "graphql"
          : m[3] === "GET" && /\/pulls\/\d+$/.test(m[4])
            ? "RestPull"
            : "rest");
      const vars = body.match(/^variables:\n+```json\n([\s\S]*?)\n```/m)?.[1] ?? "";
      let pr = Number(vars.match(/"pr":\s*(\d+)/)?.[1]) || null;
      if (!pr && m[2] === "REST") pr = Number(m[4].match(/\/pulls\/(\d+)/)?.[1]) || null;
      if (!pr) pr = headPr.get(vars.match(/"headRef":\s*"(\w+)"/)?.[1]) ?? null;
      const inv = pick(open(t), pr, k, t);
      if (!inv) continue;
      const req = { k, t, op, transport: m[2], cost: null };
      // Whether the invocation sent any mutation, past the cutoff included: an
      // apply that sent none failed before mutating anything.
      if (MUTATION_OPS.has(op) || (m[2] === "REST" && m[3] !== "GET")) inv.mutated = true;
      if (t <= until) inv.reqs.push(req);
      inv.pending.set(k, req);
      inv.nextK = k + 1;
      touch(inv, t);
    } else if ((m = e.head.match(/^### #(\d+) (GraphQL|REST) response — .* · (\S+)$/))) {
      const k = Number(m[1]);
      const t = secs(m[3]);
      const cands = open(t).filter((i) => i.pending.has(k));
      if (cands.length > 1) ambiguous(t);
      const inv = cands.sort((a, b) => a.pending.get(k).t - b.pending.get(k).t)[0];
      if (!inv) continue;
      const req = inv.pending.get(k);
      inv.pending.delete(k);
      touch(inv, t);
      const c = body.match(/^graphql-query: cost (\d+)/m);
      if (c && t <= until) req.cost = Number(c[1]);
      const head = body.match(/"headRefOid":\s*"(\w+)"/)?.[1];
      if (head && inv.pr) headPr.set(head, inv.pr);
    } else if ((m = e.head.match(/^### Output \((\w+)\) · (\S+)$/))) {
      const t = secs(m[2]);
      const out = body.replace(/^\n*```\n/, "").replace(/\n```\n*$/, "");
      const pr = Number(out.match(/^# PR #(\d+) \[/m)?.[1]) || null;
      // A poll prints a `# PR #N [ACTION]` header; an apply does not.
      let cands = open(t).filter(
        (i) => !i.outs.length && (pr ? i.pr === pr && i.kind === "poll" : i.kind !== "poll"),
      );
      // Overlapping applies: narrow by the IDs the output names, then by kind.
      const narrow = (keep) => {
        const c = cands.filter(keep);
        if (c.length) cands = c;
      };
      const ids = pr ? [] : (out.match(/\b(?:PRRT|PRRC|PRR|IC)_[\w-]+/g) ?? []);
      if (cands.length > 1 && ids.length) narrow((i) => ids.some((id) => i.args.includes(id)));
      if (cands.length > 1 && !pr)
        narrow((i) => i.kind === (/Shepherd Journal/.test(out) ? "journal" : "review"));
      // An output reporting applied mutations is the run's that sent them.
      if (cands.length > 1 && /^(?:Replied|Resolved|Minimized|Dismissed)\b/m.test(out))
        narrow((i) => i.mutated);
      // Still ambiguous: the output stays uncaptured rather than go to a guess.
      if (cands.length > 1) {
        ambiguous(t);
        continue;
      }
      const inv = cands[0];
      if (!inv) continue;
      if (t <= until)
        inv.outs.push({
          chars: out.length,
          // Recorded sessions predate the v1 rename of the old action header to TRIAGE.
          action: recordedAction(out.match(/^# PR #\d+ \[([A-Z_]+)\]/m)?.[1] ?? null),
          readyDelayElapsed: /^# PR #\d+ \[CANCEL\] — ready-delay-elapsed$/m.test(out),
        });
      touch(inv, t);
      inv.closed = true;
    }
  }
  return invs.filter((i) => scope.has(i.pr) && i.kind !== "other");
}

/** A poll's ticks: its snapshot requests, split where they pause for an interval. */
function tickGroups(reqs) {
  const groups = [];
  let prev = null;
  for (const r of reqs.filter((r) => SNAPSHOT_OPS.has(r.op))) {
    if (prev == null || r.t - prev >= TICK_GAP_SECONDS) groups.push([]);
    groups.at(-1).push(r.op);
    prev = r.t;
  }
  return groups;
}

/**
 * `ticks`, and `changedTicks`: the ticks after the first whose fingerprint
 * missed, so they read BatchPr too. The recorded logs predate #542, which
 * folded the fingerprint into BatchPr's first page; the charge no longer adds
 * a point for them, and the count stays as recorded evidence.
 */
function pollTicks(reqs) {
  const groups = tickGroups(reqs);
  const changedTicks = groups
    .slice(1)
    .filter((g) => g.includes("PrFingerprint") && g.includes("BatchPr")).length;
  return { ticks: groups.length, ...(changedTicks && { changedTicks }) };
}

function invocationRecord(inv, t0) {
  const gqlReqs = inv.reqs.filter((r) => r.transport === "GraphQL");
  const rec = {
    t: Math.round(inv.t - t0),
    seconds: Math.round(inv.lastCounted - inv.t),
    kind: inv.kind,
    ...(/--until-terminal/.test(inv.args) && { untilTerminal: true }),
    ...(inv.kind === "poll" && pollTicks(inv.reqs)),
    action: inv.outs[0]?.action ?? null,
    outChars: inv.outs[0]?.chars ?? null,
    ...(inv.outs[0]?.readyDelayElapsed && { readyDelayElapsed: true }),
    graphqlRequests: gqlReqs.length,
    graphqlCost: gqlReqs.reduce((s, r) => s + (r.cost ?? 0), 0),
    graphqlMutations: gqlReqs.filter((r) => MUTATION_OPS.has(r.op)).length,
    graphqlNoCost: gqlReqs.filter((r) => r.cost == null && !MUTATION_OPS.has(r.op)).length,
    restRequests: inv.reqs.length - gqlReqs.length,
    // Per GraphQL operation: [requests, logged cost].
    graphqlByOp: gqlReqs.reduce((o, r) => {
      const [n, c] = o[r.op] ?? [0, 0];
      o[r.op] = [n + 1, c + (r.cost ?? 0)];
      return o;
    }, {}),
  };
  if (inv.kind === "review")
    rec.apply = {
      replies: idCount(inv.args, "reply-thread-ids"),
      resolves: idCount(inv.args, "resolve-thread-ids"),
      minimizes: idCount(inv.args, "minimize-comment-ids"),
      dismissals: idCount(inv.args, "dismiss-review-ids"),
      ...(/--require-sha\b/.test(inv.args) && { requireSha: true }),
      // It sent no mutation (it exited first): nothing was applied.
      ...(!inv.mutated && { failed: true }),
    };
  return rec;
}

// --- extraction: transcripts ------------------------------------------------------

const readJsonl = (path) =>
  readFileSync(path, "utf8")
    .split("\n")
    .flatMap((l) => {
      try {
        return l ? [JSON.parse(l)] : [];
      } catch {
        return [];
      }
    });

const resultText = (b) =>
  typeof b.content === "string"
    ? b.content
    : (b.content ?? []).map((x) => (x?.type === "text" ? x.text : "")).join("");

const SHEPHERD_CLI = /(?:^|[\s;&|(])(?:npx (?:--prefix \S+ )?)?(?:pulse engine|pr-shepherd)(?=\s)/m;
const GH_PR_STATE =
  /\bgh (?:pr (?:view|checks|ready|edit|comment|review)\b|api\b[^\n|;]*(?:\/pulls\/\d+|graphql[^\n]*pullRequest))/;
const POLL_FILE = /\bp(\d+)[a-z]?\.md\b/g;
const ENV_FAILURE =
  /^(?:This (?:session|agent) is isolated in the worktree|.*\b(?:Operation not permitted|Author identity unknown|index\.lock)\b)|pr-shepherd error: Command failed|exit 70\b|Exit code 70\b/m;

/**
 * Classify one tool call. `shepherd`: pr-shepherd invocations, reads of their
 * redirected output, and gh PR-state reads and mutations. `overhead`: calls the
 * environment refused or broke (worktree guard, sandbox, git identity, a poll
 * run outside the repo). Everything else is `common`.
 */
function classify(use, result, bgPrs, scope) {
  const input = use.input ?? {};
  const text =
    use.name === "Bash"
      ? (input.command ?? "")
      : use.name === "Read"
        ? (input.file_path ?? "")
        : JSON.stringify(input);
  const inScope = (n) => scope.has(n);
  const prs = new Set();
  for (const m of text.matchAll(
    /(?:(?:pulse engine|pr-shepherd)(?: apply \w+)? (?:\S+\/pull\/)?|\/pull\/|\bpulls\/|number:\s*|gh pr \w+ )(\d+)\b/g,
  ))
    if (inScope(Number(m[1]))) prs.add(Number(m[1]));
  // The `iterate` and `poll` subcommands, only where a command runs them.
  if (use.name === "Bash")
    for (const m of text.matchAll(
      /(?:pulse engine|pr-shepherd) (?:iterate|poll) (?:\S+\/pull\/)?(\d+)\b/g,
    ))
      if (inScope(Number(m[1]))) prs.add(Number(m[1]));
  for (const m of text.matchAll(POLL_FILE)) if (inScope(Number(m[1]))) prs.add(Number(m[1]));
  for (const [id, p] of bgPrs) if (text.includes(id)) p.forEach((n) => prs.add(n));
  // A batched `for n in 520 521; do …` loop, at the start or after a `cd …`.
  const loop = use.name === "Bash" && text.match(/\bfor n in ((?:\d+ ?)+)/);
  if (loop) for (const n of loop[1].trim().split(" ")) if (inScope(Number(n))) prs.add(Number(n));
  const readsPolls =
    (POLL_FILE.test(text) || [...bgPrs.keys()].some((id) => text.includes(id))) && prs.size > 0;
  POLL_FILE.lastIndex = 0;
  const reader = use.name === "Read" || use.name === "Bash" || /Output$/.test(use.name);
  // Reads pr-shepherd's own output: a poll file, or a background CLI run's.
  const readsOutput =
    reader &&
    readsPolls &&
    (POLL_FILE.test(text) || [...bgPrs].some(([id, p]) => p.cli && text.includes(id)));
  POLL_FILE.lastIndex = 0;
  // An explicit PR-state call counts only when it names an in-scope PR: one
  // for any other PR is not charged to the PR last shepherded.
  const shepherd =
    (use.name === "Bash" && (SHEPHERD_CLI.test(text) || GH_PR_STATE.test(text)) && prs.size > 0) ||
    (reader && readsPolls);
  const env = ENV_FAILURE.test(result.slice(0, 600));
  return {
    bucket: env ? "overhead" : shepherd ? "shepherd" : "common",
    prs: [...prs],
    isCli: SHEPHERD_CLI.test(text),
    readsOutput,
  };
}

/**
 * One transcript as a list of API requests (deduplicated by message id: Claude
 * Code splits one response into several events) and their tool calls.
 */
function parseTranscript(path, until) {
  const events = readJsonl(path).filter((e) => !until || !e.timestamp || e.timestamp <= until);
  const calls = [];
  const byId = new Map();
  const results = new Map();
  events.forEach((e, idx) => {
    if (e.type === "assistant" && e.message?.id) {
      let c = byId.get(e.message.id);
      if (!c) {
        c = {
          idx,
          lastIdx: idx,
          t: e.timestamp,
          usage: e.message.usage,
          uses: [],
          thinking: false,
        };
        byId.set(e.message.id, c);
        calls.push(c);
      }
      c.lastIdx = idx;
      const u = e.message.usage;
      if (u)
        c.usage = {
          ...u,
          output_tokens: Math.max(u.output_tokens ?? 0, c.usage?.output_tokens ?? 0),
        };
      for (const b of e.message.content ?? []) {
        if (b?.type === "tool_use") c.uses.push(b);
        if (b?.type === "thinking" || b?.type === "redacted_thinking") c.thinking = true;
      }
    }
    if (e.type === "user" && Array.isArray(e.message?.content))
      for (const b of e.message.content)
        if (b?.type === "tool_result")
          results.set(b.tool_use_id, {
            text: resultText(b),
            idx,
            isError: !!b.is_error,
          });
  });
  return { events, calls, results };
}

const prompt = (u) =>
  (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
/** Real spend of one request, in the bench's input-token equivalents. */
const realIte = (u) =>
  (u.input_tokens ?? 0) +
  MODEL.cacheWriteMultiplier * (u.cache_creation_input_tokens ?? 0) +
  MODEL.cacheReadMultiplier * (u.cache_read_input_tokens ?? 0) +
  MODEL.outputMultiplier * (u.output_tokens ?? 0);

const emptyBucket = () => ({
  ite: 0,
  turns: 0,
  calls: 0,
  resultChars: 0,
  measuredChars: 0,
  resultTokens: 0,
});
/** Per-turn reminders Claude Code adds after every result; the fit's intercept absorbs them. */
const QUIET_ATTACHMENTS = new Set(["total_tokens_reminder", "deferred_tools_record"]);

/**
 * Walk one transcript: attribute each request's spend to the buckets of the
 * calls it emitted, measure each result's real tokens from the next request's
 * prompt growth, and collect clean samples for the chars/token fit.
 */
function walkTranscript(tr, { scope, coordinator, add, samples }) {
  const bgPrs = new Map();
  let current = null; // the PR this transcript last shepherded
  let started = coordinator;
  tr.calls.forEach((c, i) => {
    const next = tr.calls[i + 1];
    const delta =
      next && c.usage && next.usage
        ? prompt(next.usage) - prompt(c.usage) - (c.usage.output_tokens ?? 0)
        : null;
    const items = c.uses.map((u) => {
      const r = tr.results.get(u.id) ?? {
        text: "",
        idx: c.lastIdx,
        isError: false,
      };
      const k = classify(u, r.text, bgPrs, scope);
      const bg = r.text.match(/Command running in background with ID: (\w+)/);
      if (bg && k.prs.length) bgPrs.set(bg[1], Object.assign([...k.prs], { cli: k.isCli }));
      return { u, r, k };
    });
    // Clean sample: one call, one result, nothing else between the requests.
    if (next && items.length === 1 && delta != null) {
      const between = tr.events.slice(c.lastIdx + 1, next.idx);
      const users = between.filter((e) => e.type === "user");
      const clean =
        users.length === 1 &&
        users[0].message.content.length === 1 &&
        items[0].r.idx === tr.events.indexOf(users[0]) &&
        between.every((e) => e.type === "user" || QUIET_ATTACHMENTS.has(e.attachment?.type)) &&
        delta >= 0;
      if (clean)
        samples.push({
          chars: items[0].r.text.length,
          tokens: delta,
          // pr-shepherd's output, whether returned directly or read back
          // from a redirected file.
          shepherd:
            items[0].k.bucket === "shepherd" && (items[0].k.isCli || items[0].k.readsOutput),
          thinking: c.thinking,
        });
    }
    const chars = items.reduce((s, x) => s + x.r.text.length, 0);
    const ite = c.usage ? realIte(c.usage) : 0;
    if (!items.length) {
      if (started)
        add(coordinator ? null : current, coordinator ? "coordination" : "common", {
          ite,
          turns: 1,
        });
      return;
    }
    for (const { r, k } of items) {
      if (k.isCli && k.prs.length && k.bucket !== "overhead") started = true;
      if (k.bucket === "shepherd" && k.prs.length) current = k.prs.at(-1);
      if (!started) continue;
      const share = 1 / items.length;
      // A prompt that shrank or grew past the results was compacted or took on
      // other input: no measurement.
      const measurable = delta != null && chars && delta >= 0 && delta <= chars + 1000;
      const tokens = measurable ? (delta * r.text.length) / chars : null;
      const bucket = coordinator && k.bucket === "common" ? "coordination" : k.bucket;
      const prs = coordinator
        ? bucket === "coordination"
          ? [null]
          : k.prs.length
            ? k.prs
            : [null]
        : k.bucket === "shepherd" && k.prs.length
          ? k.prs
          : [current];
      for (const pr of prs)
        add(pr, bucket, {
          ite: (ite * share) / prs.length,
          turns: share / prs.length,
          calls: 1 / prs.length,
          resultChars: r.text.length / prs.length,
          ...(tokens != null && {
            measuredChars: r.text.length / prs.length,
            resultTokens: tokens / prs.length,
          }),
          ...(k.isCli && bucket === "shepherd" && { cliResults: 1 / prs.length }),
        });
    }
  });
}

/** Least-squares fit of tokens = intercept + chars / charsPerToken. */
function fit(samples) {
  const n = samples.length;
  if (n < 3) return null;
  const mx = samples.reduce((s, x) => s + x.chars, 0) / n;
  const my = samples.reduce((s, x) => s + x.tokens, 0) / n;
  const sxx = samples.reduce((s, x) => s + (x.chars - mx) ** 2, 0);
  const sxy = samples.reduce((s, x) => s + (x.chars - mx) * (x.tokens - my), 0);
  const slope = sxy / sxx;
  const intercept = my - slope * mx;
  const ssr = samples.reduce((s, x) => s + (x.tokens - intercept - slope * x.chars) ** 2, 0);
  const sst = samples.reduce((s, x) => s + (x.tokens - my) ** 2, 0);
  const big = samples
    .filter((x) => x.chars >= 2000)
    .map((x) => x.chars / (x.tokens - intercept))
    .filter((r) => r > 0)
    .sort((a, b) => a - b);
  const q = (p) => (big.length ? big[Math.min(big.length - 1, Math.floor(p * big.length))] : null);
  const r2 = (v) => (v == null ? null : Math.round(v * 100) / 100);
  return {
    samples: n,
    charsPerToken: r2(1 / slope),
    intercept: Math.round(intercept),
    r2: r2(1 - ssr / sst),
    perSample: {
      samples: big.length,
      p10: r2(q(0.1)),
      p50: r2(q(0.5)),
      p90: r2(q(0.9)),
    },
  };
}

// --- extraction: PR content --------------------------------------------------------

/** Per-item sizes and times of one PR's GitHub content. No text survives. */
/** Characters of the body's Shepherd Journal `<details>` block, its leading blank line included. */
function journalChars(body) {
  const m = body.match(/\n*<details>\n<summary>Shepherd Journal<\/summary>\n[\s\S]*?\n<\/details>/);
  return m ? jsonChars(m[0]) : 0;
}

/**
 * Characters `text` takes inside a JSON string, escapes included. The baselines
 * read titles, bodies and paths only as JSON (`gh pr view --json`, `gh api`, MCP),
 * where each newline, quote or backslash costs two characters.
 */
const jsonChars = (text) => JSON.stringify(text).length - 2;

function prContent(raw, t0) {
  const p = raw.data.repository.pullRequest;
  const rel = (iso) => (iso ? Math.round(secs(iso) - t0) : null);
  return {
    titleChars: jsonChars(p.title),
    bodyChars: jsonChars(p.body),
    // The Shepherd Journal block `apply journal` wrote; the baselines never write it.
    journalChars: journalChars(p.body),
    threads: p.reviewThreads.nodes.map((t) => ({
      resolved: t.isResolved,
      outdated: t.isOutdated,
      pathChars: jsonChars(t.path),
      hasLine: t.line != null,
      comments: t.comments.nodes.map((c) => ({
        t: rel(c.createdAt),
        chars: jsonChars(c.body),
        urlChars: c.url.length,
      })),
    })),
    comments: p.comments.nodes.map((c) => ({
      t: rel(c.createdAt),
      chars: jsonChars(c.body),
      urlChars: c.url.length,
      minimized: c.isMinimized,
    })),
    reviews: p.reviews.nodes.map((r) => ({
      t: rel(r.submittedAt),
      state: r.state,
      chars: jsonChars(r.body),
    })),
    commits: p.commits.nodes.map(({ commit }) => ({
      t: rel(commit.committedDate),
      checks: commit.checkSuites.nodes.flatMap((s) =>
        s.checkRuns.nodes.map((c) => ({
          nameChars: c.name.length,
          urlChars: c.detailsUrl?.length ?? 0,
          done: rel(c.completedAt),
          ok:
            c.conclusion === "SUCCESS" || c.conclusion === "SKIPPED" || c.conclusion === "NEUTRAL",
        })),
      ),
    })),
  };
}

// --- extraction: main ---------------------------------------------------------------

export function extract(opts) {
  const scope = new Set(opts.prs);
  const stats = { heuristic: 0 };
  const until = opts.until ? secs(opts.until) : Infinity;
  // Logs whose first invocation started by the cutoff; later worktrees add none.
  const logs = readdirSync(opts.logs)
    .filter((f) => f.endsWith(".md"))
    .map((f) => readFileSync(join(opts.logs, f), "utf8"))
    .filter((text) => {
      const first = text.match(/^## (\S+) — pr-shepherd /m);
      return first && secs(first[1]) <= until;
    });
  const invs = logs
    .flatMap((text) => parseLog(text, scope, stats, until))
    .filter((i) => !opts.until || i.t <= secs(opts.until));
  const t0 = Object.fromEntries(
    opts.prs.map((pr) => [pr, Math.min(...invs.filter((i) => i.pr === pr).map((i) => i.t))]),
  );

  const sub = join(opts.transcripts, "subagents");
  const files = [
    { path: `${opts.transcripts}.jsonl`, coordinator: true },
    ...readdirSync(sub)
      .filter((f) => f.endsWith(".jsonl") && !opts.exclude.some((x) => f.includes(x)))
      .map((f) => ({ path: join(sub, f), coordinator: false })),
  ];
  const measured = new Map(opts.prs.map((pr) => [pr, {}]));
  const totals = { agents: {}, coordinator: {} };
  const samples = [];
  let transcripts = 0;
  for (const f of files) {
    const tr = parseTranscript(f.path, opts.until);
    // Only transcripts that ran pr-shepherd on an in-scope PR take part.
    const ran = tr.calls.some((c) =>
      c.uses.some((u) => {
        const k = classify(u, tr.results.get(u.id)?.text ?? "", new Map(), scope);
        return k.isCli && k.prs.length;
      }),
    );
    if (!ran) continue;
    transcripts++;
    const add = (pr, bucket, v) => {
      const sinks = [f.coordinator ? totals.coordinator : totals.agents];
      if (pr && measured.has(pr)) sinks.push(measured.get(pr));
      for (const s of sinks) {
        s[bucket] ??= emptyBucket();
        for (const [key, val] of Object.entries(v)) s[bucket][key] = (s[bucket][key] ?? 0) + val;
      }
    };
    walkTranscript(tr, { scope, coordinator: f.coordinator, add, samples });
  }
  const roundBucket = (b) =>
    Object.fromEntries(Object.entries(b).map(([k, v]) => [k, Math.round(v * 10) / 10]));
  const roundAll = (o) =>
    Object.fromEntries(Object.entries(o).map(([k, v]) => [k, roundBucket(v)]));

  return {
    note: "Generated by `node evals/tokens/sessions.mjs --extract`. Numbers only: seconds are relative to each PR's first poll.",
    sources: {
      transcripts,
      debugLogs: logs.length,
      heuristicAttributions: stats.heuristic,
    },
    apiUsageRecorded: false,
    charsPerToken: {
      all: fit(samples),
      shepherd: fit(samples.filter((s) => s.shepherd)),
      noThinking: fit(samples.filter((s) => !s.thinking)),
    },
    buckets: {
      agents: roundAll(totals.agents),
      coordinator: roundAll(totals.coordinator),
    },
    prs: opts.prs.map((pr) => ({
      pr,
      invocations: invs
        .filter((i) => i.pr === pr)
        .sort((a, b) => a.t - b.t)
        .map((i) => invocationRecord(i, t0[pr])),
      measured: roundAll(measured.get(pr)),
      content: prContent(JSON.parse(readFileSync(join(opts.prdata, `${pr}.json`), "utf8")), t0[pr]),
    })),
  };
}
