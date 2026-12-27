// SPDX-License-Identifier: MIT
import { tmpdir } from "node:os";
import { z } from "zod";
import { capture } from "../pr/process.js";
import { checkName, oid } from "../pr/evidence.js";
import type { Snapshot } from "../pr/types.js";
import { stopsFollow, type FollowPlan } from "./plan.js";

const id = z.number().int().positive().safe();
const repo = z.object({ id, full_name: z.string(), default_branch: z.string() });
const ref = z.object({ ref: z.string(), sha: oid, repo });
const pull = z.object({
  number: id,
  state: z.literal("open"),
  draft: z.literal(false),
  head: ref,
  base: ref,
  auto_merge: z.null(),
  labels: z.array(z.object({ name: z.string() })),
});
const run = z.object({
  id,
  node_id: z.string(),
  head_sha: oid,
  name: checkName,
  status: z.string(),
  conclusion: z.string().nullable(),
  app: z.object({ id }),
  check_suite: z.object({ id }).nullish(),
});
const result = z.object({ total_count: z.number().int().nonnegative(), check_runs: z.array(run) });
export class WorkflowPending extends Error {}
const workflow = z.object({
  id,
  run_attempt: id,
  check_suite_id: id,
  path: z.string(),
  event: z.literal("pull_request"),
  head_sha: oid,
  head_branch: z.string(),
  head_repository: z.object({ id }),
  status: z.enum(["completed", "in_progress", "queued", "pending", "waiting", "requested"]),
  conclusion: z.literal("failure").nullable(),
});

const actorQuery = z.object({
  data: z.object({ viewer: z.object({ login: z.string() }) }),
  errors: z.never().optional(),
});

async function api(endpoint: string, signal: AbortSignal, ...args: string[]) {
  const raw = await capture(
    "gh",
    ["api", "--hostname", "github.com", endpoint, ...args],
    signal,
    { ...process.env, GH_PROMPT_DISABLED: "1" },
    tmpdir(),
  );
  return JSON.parse(raw) as unknown;
}

export async function readHead(plan: FollowPlan, signal: AbortSignal) {
  const pr = pull.parse(await api(`repos/${plan.repo}/pulls/${plan.pr}`, signal));
  if (
    pr.number !== plan.pr ||
    [pr.head, pr.base].some(
      (r) =>
        r.repo.id !== plan.repositoryId ||
        r.repo.full_name.toLowerCase() !== plan.repo.toLowerCase(),
    ) ||
    pr.base.ref !== plan.base ||
    pr.head.ref !== plan.branch ||
    pr.head.ref === pr.head.repo.default_branch ||
    stopsFollow(pr.labels)
  )
    throw new Error("PR identity, ownership or stop state changed");
  return { head: pr.head.sha, base: pr.base.sha };
}

async function checkRuns(plan: FollowPlan, head: string, signal: AbortSignal) {
  const runs = result.parse(
    await api(`repos/${plan.repo}/commits/${head}/check-runs?filter=latest&per_page=100`, signal),
  );
  if (
    runs.total_count !== runs.check_runs.length ||
    runs.check_runs.some((r) => r.head_sha !== head)
  )
    throw new Error("Incomplete check runs or stale commit");
  return runs.check_runs;
}

function verifyRuns(
  plan: FollowPlan,
  snapshot: Snapshot,
  runs: z.infer<typeof run>[],
  failed?: string,
) {
  const required = failed
    ? [failed]
    : [...new Set([...plan.checks.map((c) => c.name), ...(snapshot.evidence?.required ?? [])])];
  for (const name of required) {
    const expected = plan.checks.find((c) => c.name === name);
    const observed = snapshot.evidence?.checks.find((c) => c.name === name);
    const matching = runs.filter((r) => r.name === name);
    const current = matching[0];
    if (
      !expected ||
      !observed ||
      !current ||
      matching.length !== 1 ||
      current.app.id !== expected.appId ||
      current.node_id !== observed.checkRunId ||
      current.head_sha !== snapshot.head ||
      current.status !== "completed" ||
      current.conclusion !== (failed ? "failure" : "success") ||
      current.conclusion.toUpperCase() !== observed.conclusion
    )
      throw new Error("Check source, identity or result mismatch: " + name);
  }
  if (!failed && runs.some((r) => r.status !== "completed" || r.conclusion !== "success"))
    throw new Error("Not every reported check succeeded");
}

export async function guard(
  plan: FollowPlan,
  snapshot: Snapshot,
  signal: AbortSignal,
  failed?: string,
) {
  const { head, target } = snapshot;
  const runs = await checkRuns(plan, head, signal);
  verifyRuns(plan, snapshot, runs, failed);
  let running = false;
  if (failed) {
    const observed = snapshot.evidence?.checks.find((c) => c.name === failed);
    const job = plan.checks.find((c) => c.name === failed)?.repair?.job.split(":")[0];
    const suite = runs.find((r) => r.name === failed)?.check_suite;
    if (!observed?.runId || !observed.runAttempt || !job || !suite)
      throw new Error("Missing repair workflow identity");
    const root = `repos/${plan.repo}`;
    const details = workflow.parse(await api(`${root}/actions/runs/${observed.runId}`, signal));
    running = details.status !== "completed";
    if (running !== (details.conclusion === null)) throw new Error("Inconsistent workflow status");
    const ref = z
      .object({ protected: z.literal(false), name: z.string(), commit: z.object({ sha: oid }) })
      .parse(await api(`${root}/branches/${encodeURIComponent(plan.branch)}`, signal));
    const actor = actorQuery.parse(
      await api("graphql", signal, "-f", "query=query { viewer { login } }"),
    );
    if (
      actor.data.viewer.login !== plan.actor ||
      ref.name !== plan.branch ||
      ref.commit.sha !== head ||
      String(details.id) !== observed.runId ||
      details.run_attempt !== observed.runAttempt ||
      details.check_suite_id !== suite.id ||
      details.path !== ".github/workflows/" + job ||
      details.head_repository.id !== plan.repositoryId ||
      details.head_sha !== head ||
      details.head_branch !== plan.branch
    )
      throw new Error("Changed actor, repair branch or failed workflow");
  }
  const remote = await readHead(plan, signal);
  if (remote.head !== head || remote.base !== target?.baseTipOid)
    throw new Error("Head or base changed");
  if (running) throw new WorkflowPending("Waiting for failed workflow to finish");
}

const pushRuns = z.object({
  total_count: z.number().int().nonnegative(),
  workflow_runs: z.array(
    workflow
      .pick({ check_suite_id: true, head_sha: true, head_branch: true, head_repository: true })
      .extend({
        event: z.string(),
        status: z.string(),
        conclusion: z.string().nullable(),
      }),
  ),
});

export async function postMerge(plan: FollowPlan, sha: string, signal: AbortSignal) {
  if (!plan.postMergeChecks.length) return "not_requested";
  const runs = await checkRuns(plan, sha, signal);
  // A merge group and a base push can run the same job on exactly the same SHA.
  const query = new URLSearchParams({
    event: "push",
    branch: plan.base,
    head_sha: sha,
    per_page: "100",
  });
  const page = pushRuns.parse(await api(`repos/${plan.repo}/actions/runs?${query}`, signal));
  if (page.total_count !== page.workflow_runs.length)
    throw new Error("Incomplete push workflow evidence");
  const target = new Map<number, (typeof page.workflow_runs)[number]>();
  for (const run of page.workflow_runs) {
    if (
      run.event !== "push" ||
      run.head_sha !== sha ||
      run.head_branch !== plan.base ||
      run.head_repository.id !== plan.repositoryId
    )
      continue;
    if (target.has(run.check_suite_id)) throw new Error("Ambiguous push workflow");
    target.set(run.check_suite_id, run);
  }
  let waiting = false;
  for (const name of plan.postMergeChecks) {
    const checks = runs.filter(
      (c) => c.name === name && c.check_suite && target.has(c.check_suite.id),
    );
    const current = checks[0];
    if (
      checks.length > 1 ||
      (current && current.app.id !== plan.checks.find((c) => c.name === name)?.appId)
    )
      return "failed";
    const parent = current?.check_suite && target.get(current.check_suite.id);
    if (!current || current.status !== "completed" || parent?.status !== "completed")
      waiting = true;
    else if (current.conclusion !== "success" || parent.conclusion !== "success") return "failed";
  }
  return waiting ? "pending" : "passed";
}
