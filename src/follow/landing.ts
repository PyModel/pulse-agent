// SPDX-License-Identifier: MIT
import { tmpdir } from "node:os";
import { z } from "zod";
import { stopsFollow } from "./plan.js";
import { runProcess } from "../core/executor.js";
import { checkName, identifier, oid } from "../pr/evidence.js";
import { isValidGitHubRepo, resolveGitHubHost } from "../pr/types.js";

const databaseId = z.number().int().positive().safe();
const targetSchema = z.object({
  repo: z.string().refine(isValidGitHubRepo),
  repositoryId: databaseId,
  actor: z.string().min(1),
  checks: z.array(z.object({ name: checkName, appId: databaseId })).min(1),
  pr: z.number().int().positive().max(2_147_483_647),
  head: oid,
  base: checkName,
  baseSha: oid,
  branch: checkName,
  method: z.enum(["merge", "squash", "rebase", "queue"]),
  requiredChecks: z.array(checkName).min(1),
  observed: z.array(z.object({ name: checkName, id: identifier })).optional(),
});
export type LandingTarget = z.infer<typeof targetSchema>;
export interface LandingObservation {
  state: "open" | "queued" | "merged" | "closed" | "changed" | "blocked";
  detail: string;
  sha?: string;
}

// Keep recovery independent of the availability of rules, checks and merge permissions.
const readQuery = `query PulseLanding($owner:String!, $name:String!, $pr:Int!, $guard:Boolean!) {
  viewer{login}
  repository(owner:$owner, name:$name) {
    databaseId nameWithOwner
    mergeCommitAllowed @include(if:$guard)
    squashMergeAllowed @include(if:$guard)
    rebaseMergeAllowed @include(if:$guard)
    pullRequest(number:$pr) {
      id number state merged mergeCommit{oid} isInMergeQueue autoMergeRequest{enabledAt}
      headRefName headRefOid headRepository{nameWithOwner} baseRefName baseRefOid
      baseRef {
        target{oid}
        branchProtectionRule @include(if:$guard) {
          requiresStatusChecks requiresStrictStatusChecks requiredStatusChecks{context app{databaseId}}
        }
        rules(first:100) @include(if:$guard) {
          pageInfo{hasNextPage}
          nodes{type parameters{... on RequiredStatusChecksParameters {
            strictRequiredStatusChecksPolicy requiredStatusChecks{context integrationId}
          }}}
        }
      }
      ... on PullRequest @include(if:$guard) {
        labels(first:100){pageInfo{hasNextPage} nodes{name}}
        stack{id} viewerCanMergeAsAdmin isDraft mergeable mergeStateStatus reviewDecision
        isMergeQueueEnabled mergeQueue{configuration{mergingStrategy}}
        commits(last:1){nodes{commit{oid statusCheckRollup{state contexts(first:100){
          pageInfo{hasNextPage}
          nodes{
            __typename
            ... on CheckRun{id name status conclusion checkSuite{app{databaseId}}}
            ... on StatusContext{id context state}
          }
        }}}}}
      }
    }
  }
}`;
const mergeQuery = `mutation PulseMerge($input:MergePullRequestInput!) {
  mergePullRequest(input:$input){pullRequest{id merged}}
}`;
const enqueueQuery = `mutation PulseEnqueue($input:EnqueuePullRequestInput!) {
  enqueuePullRequest(input:$input){mergeQueueEntry{id}}
}`;

const commit = z.object({ oid });
const identity = z.object({ nameWithOwner: z.string() });
const node = z.object({ id: identifier });
const status = z.object({
  id: identifier,
  number: z.number().int(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  merged: z.boolean(),
  mergeCommit: commit.nullable(),
  headRefName: checkName,
  headRefOid: oid,
  headRepository: identity.nullable(),
  baseRefName: checkName,
  baseRefOid: oid,
  baseRef: z.object({ target: commit }).nullable(),
  isInMergeQueue: z.boolean(),
  autoMergeRequest: z.object({ enabledAt: z.string().min(1) }).nullable(),
});
const completePage = z.object({ hasNextPage: z.literal(false) });
const required = z.object({
  strictRequiredStatusChecksPolicy: z.boolean(),
  requiredStatusChecks: z
    .array(z.object({ context: checkName, integrationId: databaseId.nullable() }))
    .min(1),
});
const protection = z.object({
  branchProtectionRule: z
    .object({
      requiresStatusChecks: z.boolean(),
      requiresStrictStatusChecks: z.boolean(),
      requiredStatusChecks: z
        .array(z.object({ context: checkName, app: z.object({ databaseId }).nullable() }))
        .nullable(),
    })
    .nullable(),
  rules: z.object({
    pageInfo: completePage,
    nodes: z.array(z.object({ type: z.string(), parameters: z.unknown() })),
  }),
});
const passed = z.discriminatedUnion("__typename", [
  z.object({
    id: identifier,
    __typename: z.literal("CheckRun"),
    name: checkName,
    checkSuite: z.object({ app: z.object({ databaseId }).nullable() }).nullable(),
    status: z.literal("COMPLETED"),
    conclusion: z.literal("SUCCESS"),
  }),
  z.object({
    id: identifier,
    __typename: z.literal("StatusContext"),
    context: checkName,
    state: z.literal("SUCCESS"),
  }),
]);
const passingHead = commit.extend({
  statusCheckRollup: z.object({
    state: z.literal("SUCCESS"),
    contexts: z.object({ pageInfo: completePage, nodes: z.array(passed).min(1) }),
  }),
});
const preflight = z.object({
  mergeCommitAllowed: z.boolean(),
  squashMergeAllowed: z.boolean(),
  rebaseMergeAllowed: z.boolean(),
  pullRequest: z.object({
    baseRef: protection,
    labels: z.object({
      pageInfo: completePage,
      nodes: z.array(z.object({ name: z.string() })).refine((labels) => !stopsFollow(labels)),
    }),
    stack: z.null(),
    viewerCanMergeAsAdmin: z.literal(false),
    isDraft: z.literal(false),
    mergeable: z.literal("MERGEABLE"),
    mergeStateStatus: z.literal("CLEAN"),
    reviewDecision: z.literal("APPROVED").nullable(),
    isMergeQueueEnabled: z.boolean(),
    mergeQueue: z
      .object({ configuration: z.object({ mergingStrategy: z.literal("ALLGREEN") }) })
      .nullable(),
    commits: z.object({ nodes: z.tuple([z.object({ commit: passingHead })]) }),
  }),
});

function validated(raw: LandingTarget): LandingTarget {
  const target = targetSchema.parse(raw);
  if (resolveGitHubHost() !== "github.com") throw new Error("Landing only supports github.com");
  if (target.branch === target.base) throw new Error("Source and target branch must differ");
  return target;
}

async function api(signal: AbortSignal, endpoint: string, body?: unknown): Promise<unknown> {
  signal.throwIfAborted();
  const result = await runProcess(
    "gh",
    ["api", "--hostname", "github.com", endpoint, ...(body ? ["--input", "-"] : [])],
    {
      cwd: tmpdir(),
      signal,
      timeoutMs: 60_000,
      stdin: body ? JSON.stringify(body) : undefined,
      env: { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" },
    },
  );
  signal.throwIfAborted();
  if (result.exitCode !== 0 || result.timedOut || result.cancelled)
    throw new Error("GitHub landing request failed. Reconcile with a fresh read.");
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error("Malformed GitHub landing response");
  }
}

async function graphql(signal: AbortSignal, query: string, variables: Record<string, unknown>) {
  const raw = await api(signal, "graphql", { query, variables });
  const parsed = z
    .object({
      errors: z.array(z.unknown()).length(0).optional(),
      data: z.record(z.string(), z.unknown()),
    })
    .safeParse(raw);
  if (!parsed.success) throw new Error("Incomplete GitHub landing response");
  return parsed.data;
}

async function read(target: LandingTarget, signal: AbortSignal, guard: boolean) {
  const [owner, name] = target.repo.split("/");
  const { data } = await graphql(signal, readQuery, { owner, name, pr: target.pr, guard });
  const viewer = z.object({ login: z.string() }).parse(data.viewer);
  const result = identity.extend({ databaseId, pullRequest: status }).parse(data.repository);
  if (
    viewer.login.toLowerCase() !== target.actor.toLowerCase() ||
    result.databaseId !== target.repositoryId ||
    result.nameWithOwner.toLowerCase() !== target.repo.toLowerCase() ||
    result.pullRequest.number !== target.pr
  )
    throw new Error("Unexpected GitHub landing target");
  return { raw: data.repository, pr: result.pullRequest };
}

async function observe(
  target: LandingTarget,
  pr: z.infer<typeof status>,
  signal: AbortSignal,
): Promise<LandingObservation> {
  if (
    pr.headRefName !== target.branch ||
    pr.headRefOid !== target.head ||
    pr.baseRefName !== target.base ||
    pr.headRepository?.nameWithOwner.toLowerCase() !== target.repo.toLowerCase()
  )
    return { state: "changed", detail: "The pull request source, head or target branch changed" };
  if (pr.merged !== (pr.state === "MERGED"))
    return { state: "blocked", detail: "Contradictory GitHub merge state" };
  if (pr.state === "CLOSED")
    return { state: "closed", detail: "Pull request closed without merging" };
  const tip = pr.baseRef?.target.oid;
  if (!tip) return { state: "blocked", detail: "Target branch unavailable" };
  if (pr.merged) {
    const sha = pr.mergeCommit?.oid;
    if (!sha) return { state: "blocked", detail: "Missing merge commit" };
    // A later PR may already have advanced the target branch. Compare immutable commits.
    if (sha !== tip) {
      const comparison = await api(
        signal,
        `repos/${target.repo}/compare/${sha}...${tip}?per_page=1`,
      );
      const same = z
        .object({
          status: z.literal("ahead"),
          base_commit: z.object({ sha: z.literal(sha) }),
          merge_base_commit: z.object({ sha: z.literal(sha) }),
        })
        .safeParse(comparison);
      if (!same.success)
        return { state: "blocked", detail: "Merge commit not confirmed on the target branch" };
    }
    return { state: "merged", sha, detail: "Confirmed merge on the target branch" };
  }
  if (pr.isInMergeQueue || pr.autoMergeRequest)
    return {
      state: "queued",
      detail: pr.isInMergeQueue
        ? "Pull request in merge queue"
        : "GitHub auto-merge already enabled",
    };
  if (pr.baseRefOid !== target.baseSha || tip !== target.baseSha)
    return { state: "changed", detail: "The target branch advanced" };
  return { state: "open", detail: "Pull request is open" };
}

export async function inspectLanding(
  raw: LandingTarget,
  signal: AbortSignal,
): Promise<LandingObservation> {
  const target = validated(raw);
  const { pr } = await read(target, signal, false);
  return observe(target, pr, signal);
}

function guardSubmission(target: LandingTarget, raw: unknown) {
  const parsed = preflight.safeParse(raw);
  if (!parsed.success)
    throw new Error("Landing requires a clean, non-bypassable PR and complete successful checks");
  const { pullRequest: pr, ...repo } = parsed.data;
  const { branchProtectionRule: classic, rules } = pr.baseRef;
  const expected = new Map(target.checks.map(({ name, appId }) => [name, appId]));
  const names = new Set<string>();
  function requireCheck(name: string, integrationId: number | null) {
    // A null source lets any App report this check, including on a rebuilt merge group.
    if (expected.get(name) !== integrationId)
      throw new Error("Required check or GitHub App changed");
    names.add(name);
  }
  if (classic?.requiresStatusChecks) {
    if (!classic.requiredStatusChecks?.length) throw new Error("Missing protected branch checks");
    for (const check of classic.requiredStatusChecks)
      requireCheck(check.context, check.app?.databaseId ?? null);
  }
  let strict = Boolean(names.size && classic?.requiresStrictStatusChecks);
  let queued = pr.isMergeQueueEnabled;
  for (const rule of rules.nodes) {
    if (rule.type === "MERGE_QUEUE") queued = true;
    if (rule.type !== "REQUIRED_STATUS_CHECKS") continue;
    const settings = required.parse(rule.parameters);
    strict ||= settings.strictRequiredStatusChecksPolicy;
    for (const check of settings.requiredStatusChecks)
      requireCheck(check.context, check.integrationId);
  }
  if (queued !== (target.method === "queue") || queued !== Boolean(pr.mergeQueue))
    throw new Error("Merge queue policy does not match the approved route");
  if (target.method !== "queue") {
    if (!strict) throw new Error("Direct merge requires strict branch protection");
    const allowed = {
      merge: repo.mergeCommitAllowed,
      rebase: repo.rebaseMergeAllowed,
      squash: repo.squashMergeAllowed,
    };
    if (!allowed[target.method])
      throw new Error("Repository does not allow the selected merge method");
  }
  const [{ commit: head }] = pr.commits.nodes;
  const jobs = head.statusCheckRollup.contexts.nodes;
  const identities = new Map(target.observed?.map((check) => [check.name, check.id]));
  if (
    !target.observed ||
    identities.size !== target.observed.length ||
    identities.size !== jobs.length ||
    jobs.some(
      (job) => identities.get(job.__typename === "CheckRun" ? job.name : job.context) !== job.id,
    )
  )
    throw new Error("Check identities changed after gate");
  const passedNames = new Map(
    jobs.map((job) =>
      job.__typename === "CheckRun"
        ? ([job.name, job.checkSuite?.app?.databaseId] as const)
        : ([job.context, undefined] as const),
    ),
  );
  if (
    head.oid !== target.head ||
    passedNames.size !== jobs.length ||
    expected.size !== target.checks.length ||
    expected.size !== names.size ||
    target.requiredChecks.some((name) => !names.has(name)) ||
    [...names].some((name) => passedNames.get(name) !== expected.get(name))
  )
    throw new Error("Missing, ambiguous or unprotected landing checks");
}

/** Caller owns the fresh Pulse verdict and authority. Record intent before the only write. */
export async function land(
  raw: LandingTarget,
  signal: AbortSignal,
  beforeSubmit: () => void,
): Promise<void> {
  const target = validated(raw);
  const { pr, raw: repo } = await read(target, signal, true);
  const current = await observe(target, pr, signal);
  if (current.state !== "open") throw new Error(current.detail);
  guardSubmission(target, repo);
  const queue = target.method === "queue";
  const input = {
    pullRequestId: pr.id,
    expectedHeadOid: target.head,
    ...(queue ? {} : { mergeMethod: target.method.toUpperCase() }),
  };
  signal.throwIfAborted();
  beforeSubmit();
  // The engine's asynchronous apply path can retry synchronously after an unreadable UUID.
  // This caller must reconcile interrupted writes without issuing another merge request.
  const { data } = await graphql(signal, queue ? enqueueQuery : mergeQuery, { input });
  const response = queue
    ? z.object({ enqueuePullRequest: z.object({ mergeQueueEntry: node }) })
    : z.object({
        mergePullRequest: z.object({
          pullRequest: z.object({ id: z.literal(pr.id), merged: z.literal(true) }),
        }),
      });
  if (!response.safeParse(data).success) throw new Error("Unconfirmed GitHub landing response");
}
