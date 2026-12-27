// SPDX-License-Identifier: MIT
import { setTimeout as pause } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { hasFailureEvidence, requireRepairEvidence, revalidateFailure } from "../pr/evidence.js";
import { steward, type Operations } from "../pr/steward.js";
import type { Gate, Snapshot } from "../pr/types.js";
import { WorkflowPending } from "./github.js";
import type { Journal } from "./journal.js";
import type { LandingTarget, LandingObservation } from "./landing.js";
import type { FollowPlan } from "./plan.js";

export interface OperationsForFollow {
  observe: Operations["observe"];
  gate(snapshot: Snapshot, signal: AbortSignal): Promise<Gate>;
  guard(snapshot: Snapshot, signal: AbortSignal, failed?: string): Promise<void>;
  readHead(signal: AbortSignal): Promise<{ head: string; base: string }>;
  fix?(
    snapshot: Snapshot,
    check: string,
    signal: AbortSignal,
    revalidate: () => Promise<void>,
    beforePush: (sha: string) => void,
  ): Promise<string>;
  land(target: LandingTarget, signal: AbortSignal, beforeSubmit: () => void): Promise<void>;
  inspect(target: LandingTarget, signal: AbortSignal): Promise<LandingObservation>;
  postMerge(
    sha: string,
    signal: AbortSignal,
  ): Promise<"not_requested" | "failed" | "pending" | "passed">;
  wait?(ms: number, signal: AbortSignal): Promise<void>;
  event?: Operations["event"];
  progress?(state: string, head: string, rounds: number, reasons?: string[]): void;
}
interface Options {
  plan: FollowPlan;
  method?: LandingTarget["method"];
  state: Journal;
  save(): void;
  assertCurrent(): void;
  signal: AbortSignal;
  waitSeconds: number;
}

function pinned(plan: FollowPlan, snapshot: Snapshot) {
  const t = snapshot.target;
  if (
    !t ||
    t.baseBranch !== plan.base ||
    t.headRepo?.toLowerCase() !== plan.repo.toLowerCase() ||
    snapshot.draft ||
    snapshot.evidence?.requirements?.stack
  )
    throw new Error("Unexpected, stacked, forked or draft pull request");
}

function landing(
  plan: FollowPlan,
  head: string,
  baseSha: string,
  method: LandingTarget["method"],
): LandingTarget {
  const { repo, pr, actor, repositoryId, base, branch } = plan;
  const checks = plan.checks.map(({ name, appId }) => ({ name, appId }));
  return {
    repo,
    pr,
    actor,
    repositoryId,
    branch,
    base,
    head,
    baseSha,
    method,
    checks,
    requiredChecks: checks.map((c) => c.name),
  };
}
export async function follow(options: Options, ops: OperationsForFollow) {
  const { plan, method, state, signal, save, assertCurrent, waitSeconds } = options;
  const deadline = performance.now() + waitSeconds * 1000;
  const report = (status: string, detail: string) => ({
    status,
    head: state.head,
    rounds: state.rounds,
    merged: state.merged?.sha,
    detail,
  });
  let confirmOnResume = Boolean(state.merged);
  let delay = 5000;
  const wait = async (label: string, reasons?: string[]) => {
    ops.progress?.(label, state.head, state.rounds, reasons);
    const ms = Math.min(delay, deadline - performance.now());
    if (ms <= 0) throw new Error("PR follow deadline expired");
    if (ops.wait) await ops.wait(ms, signal);
    else await pause(ms, undefined, { signal });
    delay = Math.min(60000, delay * 2);
  };
  function active() {
    signal.throwIfAborted();
    if (performance.now() >= deadline) throw new Error("PR follow deadline expired");
    assertCurrent();
  }
  for (;;) {
    active();
    if (state.merged) {
      const { sha, baseSha, method: route } = state.merged;
      if (confirmOnResume) {
        const current = await ops.inspect(landing(plan, state.head, baseSha, route), signal);
        if (current.state !== "merged" || current.sha !== sha)
          return report("blocked", "Saved merge no longer confirmed on the target branch");
        active();
        confirmOnResume = false;
      }
      const result = await ops.postMerge(sha, signal);
      active();
      if (result === "pending") {
        await wait("post_merge_ci");
        continue;
      }
      return report(
        result === "failed" ? "post_merge_failed" : "merged",
        "Remote merge confirmed. Post-merge checks " + result,
      );
    }
    if (state.pending?.action === "merge") {
      const intent = state.pending;
      const outcome = await ops.inspect(
        landing(plan, state.head, intent.baseSha, intent.method),
        signal,
      );
      if (outcome.state === "merged" && outcome.sha) {
        state.merged = { sha: outcome.sha, baseSha: intent.baseSha, method: intent.method };
        delete state.pending;
        save();
        continue;
      }
      if (outcome.state === "queued") {
        if (!intent.queued) {
          intent.queued = true;
          save();
        }
        await wait("queued");
        continue;
      }
      if (outcome.state === "open" && !intent.queued) {
        await wait("reconciling_merge");
        continue;
      }
      return report(
        "blocked",
        intent.queued && outcome.state === "open" ? "Removed from merge queue" : outcome.detail,
      );
    }
    if (state.pending?.action === "push") {
      const current = await ops.readHead(signal);
      if (current.head === state.head) {
        await wait("reconciling_push");
        continue;
      }
      if (current.head !== state.pending.commit)
        return report("stale", "A different commit reached the branch");
      state.head = current.head;
      delete state.pending;
      save();
      delay = 5000;
      ops.progress?.("pushed", state.head, state.rounds);
    }
    let last: Snapshot | undefined;
    const observe = async (stop: AbortSignal) => {
      const snapshot = await ops.observe(stop);
      if (!snapshot.reasons.some((r) => r === "PR CLOSED" || r === "PR MERGED"))
        pinned(plan, snapshot);
      last = snapshot;
      return snapshot;
    };
    const step = await steward(
      {
        observe,
        event: ops.event,
        onEvent: (e) =>
          ops.progress?.(
            e.type,
            state.head,
            state.rounds,
            e.type === "wait_tick" ? e.reasons : undefined,
          ),
        async gate(head, stop) {
          active();
          if (!last || head !== state.head || head !== last.head)
            throw new Error("Stale gate input");
          await ops.guard(last, stop);
          active();
          return ops.gate(last, stop);
        },
      },
      Math.max(1, Math.ceil((deadline - performance.now()) / 1000)),
      signal,
      { expectedHead: state.head },
    );
    active();
    const { snapshot } = step;
    if (!snapshot) throw new Error("Missing PR evidence");
    if (step.status === "stale") return report("stale", "Candidate changed during verification");
    if (step.status === "changed") {
      await wait("changed");
      continue;
    }
    if (step.status === "blocked") {
      if (
        snapshot.draft ||
        snapshot.reasons.some(
          (r) => r === "PR CLOSED" || r === "PR MERGED" || r === "Merge conflicts",
        )
      )
        return report("blocked", snapshot.reasons.join(", "));
      await wait("waiting_for_review_or_checks", step.gate?.blocked_by ?? snapshot.reasons);
      continue;
    }
    let recorded = false;
    if (step.status === "ready") {
      if (
        step.gate.pr !== plan.pr ||
        !snapshot.target ||
        !snapshot.evidence ||
        snapshot.evidence.required.some((n) => !plan.checks.some((c) => c.name === n))
      )
        return report("blocked", "Gate or protected checks differ from plan");
      await ops.guard(snapshot, signal);
      active();
      if (!method) return report("ready", "Merge authority not supplied");
      const target = landing(plan, state.head, snapshot.target.baseTipOid, method);
      target.observed = snapshot.evidence.checks.map(({ name, checkRunId, statusContextId }) => ({
        name,
        id: checkRunId ?? statusContextId ?? "",
      }));
      try {
        await ops.land(target, signal, () => {
          active();
          state.pending = { action: "merge", method, baseSha: target.baseSha, queued: false };
          save();
          recorded = true;
        });
      } catch (error) {
        signal.throwIfAborted();
        if (!recorded) throw error;
        // A lost response is indistinguishable from an accepted write until the next read.
      }
      if (!recorded) throw new Error("Missing merge intent");
      continue;
    }
    if (step.status !== "failed" || !hasFailureEvidence(snapshot))
      return report("blocked", "No actionable failure evidence");
    const check = plan.checks.find((c) => c.repair && snapshot.failedChecks.includes(c.name))?.name;
    if (
      !ops.fix ||
      !check ||
      snapshot.failedChecks.some((n) => !plan.checks.some((c) => c.name === n && c.repair))
    )
      return report(
        "blocked",
        "Failed job has no authorized repair: " + snapshot.failedChecks.join(", "),
      );
    if (state.rounds >= plan.maxRounds) return report("blocked", "Repair budget exhausted");
    requireRepairEvidence(snapshot, plan.repo, check);
    try {
      await ops.guard(snapshot, signal, check);
    } catch (error) {
      if (!(error instanceof WorkflowPending)) throw error;
      await wait("waiting_for_workflow");
      continue;
    }
    active();
    state.rounds++;
    save();
    ops.progress?.("repairing", state.head, state.rounds);
    const revalidate = async () => {
      active();
      const current = await observe(signal);
      revalidateFailure(snapshot, current, check);
      if (!isDeepStrictEqual(snapshot.evidence, current.evidence))
        throw new Error("Evidence changed during repair");
      await ops.guard(current, signal, check);
      active();
    };
    try {
      await ops.fix(snapshot, check, signal, revalidate, (commit) => {
        active();
        if (commit === state.head) throw new Error("Empty repair");
        state.pending = { action: "push", commit };
        save();
        recorded = true;
      });
    } catch (error) {
      signal.throwIfAborted();
      if (!recorded) throw error;
    }
    if (!recorded) throw new Error("Missing push intent");
  }
}
