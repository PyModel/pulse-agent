// SPDX-License-Identifier: MIT
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { z } from "zod";
import { runProcess } from "../core/executor.js";
import { checkLiveInput } from "../pr/gate.js";
import { capture } from "../pr/process.js";
import { oid, identifier } from "../pr/evidence.js";
import type { Snapshot } from "../pr/types.js";
import { type FollowPlan, digest } from "./plan.js";

const proof = z
  .object({
    version: z.literal(1),
    base_sha: oid,
    head_sha: oid,
    policy_sha: oid,
    observation: z.string(),
    producer: z.string().trim().min(1),
    gate: z
      .object({
        break_glass: z.object({ active: z.literal(false) }).optional(),
        policy_files: z.array(z.string().min(1)),
        signals: z.record(z.string(), z.object({ source: z.string().trim().min(1) }).passthrough()),
      })
      .passthrough(),
  })
  .strict();

// Only the independent collector supplies risk, review and scope.
// Never turn a green job into a blanket approval of the diff.
export async function collectGate(plan: FollowPlan, snapshot: Snapshot, signal: AbortSignal) {
  const target = snapshot.target;
  if (!target || !snapshot.evidence) throw new Error("Missing candidate identity");
  const context = {
    version: 1,
    repo: plan.repo,
    repositoryId: plan.repositoryId,
    pr: plan.pr,
    branch: plan.branch,
    base: plan.base,
    base_sha: target.baseTipOid,
    head_sha: snapshot.head,
    evidence: snapshot.evidence,
  };
  const observation = digest(JSON.stringify(context));
  const record =
    typeof plan.collector === "string"
      ? await executable(plan.collector, JSON.stringify({ ...context, observation }), signal)
      : await policyCheck(plan, plan.collector.check, snapshot, observation, signal);
  if (
    record.head_sha !== snapshot.head ||
    record.base_sha !== target.baseTipOid ||
    record.policy_sha !== target.baseTipOid ||
    record.observation !== observation ||
    record.gate.draft !== false
  )
    throw new Error("Stale, waived or mismatched evidence from collector");
  return checkLiveInput(plan, snapshot.head, JSON.stringify(record.gate), signal, {
    host: "github.com",
    root: typeof plan.collector === "string" ? dirname(plan.collector) : tmpdir(),
  });
}

async function executable(path: string, input: string, signal: AbortSignal) {
  const result = await runProcess(path, [], {
    stdin: input + "\n",
    cwd: dirname(path),
    signal,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GH_HOST: "github.com",
      GH_PROMPT_DISABLED: "1",
    },
    timeoutMs: 120000,
    maxOutputBytes: 1024 * 1024,
  });
  signal.throwIfAborted();
  if (result.exitCode !== 0 || result.timedOut || result.cancelled)
    throw new Error("Independent evidence collector failed");
  return proof.parse(JSON.parse(result.stdout));
}

// A policy App publishes an attestation for the exact prerequisite check runs.
// Pulse binds that evidence to this observation and verifies approvals independently.
async function policyCheck(
  plan: FollowPlan,
  name: string,
  snapshot: Snapshot,
  observation: string,
  signal: AbortSignal,
) {
  const checks = snapshot.evidence?.checks ?? [];
  const id = identifier.parse(checks.find((check) => check.name === name)?.checkRunId);
  const appId = plan.checks.find((check) => check.name === name)?.appId;
  if (!appId) throw new Error("Missing policy App");
  const query =
    "query($id:ID!){node(id:$id){... on CheckRun{id name status conclusion summary checkSuite{app{databaseId} commit{oid}}}}}";
  const raw = await capture(
    "gh",
    ["api", "--hostname", "github.com", "graphql", "-f", "query=" + query, "-f", "id=" + id],
    signal,
    { ...process.env, GH_PROMPT_DISABLED: "1" },
    tmpdir(),
  );
  const { data } = z
    .object({
      errors: z.never().optional(),
      data: z.object({
        node: z.object({
          id: z.literal(id),
          name: z.literal(name),
          status: z.literal("COMPLETED"),
          conclusion: z.literal("SUCCESS"),
          checkSuite: z.object({
            app: z.object({ databaseId: z.literal(appId) }),
            commit: z.object({ oid: z.literal(snapshot.head) }),
          }),
          summary: z.string().min(1).max(65535),
        }),
      }),
    })
    .parse(JSON.parse(raw));
  const { check_ids, ...record } = proof
    .omit({ observation: true })
    .extend({
      check_ids: z.record(z.string(), identifier),
    })
    .parse(JSON.parse(data.node.summary));
  const required = plan.checks.filter((c) => c.name !== name);
  if (
    Object.keys(check_ids).length !== required.length ||
    required.some(
      (c) =>
        !Object.hasOwn(check_ids, c.name) ||
        check_ids[c.name] !== checks.find((r) => r.name === c.name)?.checkRunId,
    )
  )
    throw new Error("Policy App attestation refers to stale or missing checks");
  return { ...record, observation };
}
