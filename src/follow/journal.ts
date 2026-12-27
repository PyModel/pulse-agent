// SPDX-License-Identifier: MIT
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { checkStateDirectory, readState, replaceState } from "../core/state.js";
import { PulseLock } from "../core/watcher.js";
import { oid } from "../pr/evidence.js";
import { type FollowPlan, digest } from "./plan.js";

const route = z.enum(["merge", "squash", "rebase", "queue"]);
const pending = z.discriminatedUnion("action", [
  z.object({ action: z.literal("push"), commit: oid }).strict(),
  z
    .object({
      action: z.literal("merge"),
      baseSha: oid,
      method: route,
      queued: z.boolean(),
    })
    .strict(),
]);
const record = z
  .object({
    version: z.literal(1),
    identity: z.string().regex(/^[a-f0-9]{64}$/),
    head: oid,
    rounds: z.number().int().min(0).max(10),
    pending: pending.optional(),
    merged: z.object({ sha: oid, baseSha: oid, method: route }).strict().optional(),
  })
  .strict()
  .refine((r) => !r.pending || !r.merged);
export type Journal = z.infer<typeof record>;

export function openJournal(
  plan: FollowPlan,
  identity: string,
  signal: AbortSignal,
  checkPlan: () => void,
) {
  const root = join(homedir(), ".local", "state", "pulse-agent", "follow");
  checkStateDirectory(root, true);
  const key = digest("github.com/" + plan.repositoryId + "/" + plan.pr);
  const path = join(root, key + ".json");
  const lost = new AbortController();
  const active = AbortSignal.any([signal, lost.signal]);
  const lock = new PulseLock(root, {
    lockName: key + ".lock",
    registerSignals: false,
    onError: (error) => lost.abort(error),
  });
  lock.acquire();
  try {
    let prior = readState(path);
    const saved = prior === null ? null : record.parse(JSON.parse(prior));
    if (
      saved &&
      saved.identity !== identity &&
      (saved.pending || saved.merged || saved.head === plan.head)
    )
      throw new Error(
        "A different plan owns this PR. Inspect its evidence before starting a new loop",
      );
    const current: Journal =
      saved?.identity === identity ? saved : { version: 1, identity, head: plan.head, rounds: 0 };
    function assertCurrent() {
      active.throwIfAborted();
      lock.assertHeld();
      checkPlan();
      if (readState(path) !== prior) throw new Error("Follow state changed outside this loop");
    }
    return {
      signal: active,
      current,
      assertCurrent,
      save() {
        assertCurrent();
        const text = JSON.stringify(record.parse(current));
        replaceState(path, text);
        prior = text;
      },
      close: () => lock.release(),
    };
  } catch (error) {
    lock.release();
    throw error;
  }
}
