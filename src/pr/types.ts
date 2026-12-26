import type { Evidence, ObservedTarget } from "./evidence.js";

export interface Snapshot {
  head: string;
  target?: ObservedTarget;
  evidence?: Evidence;
  state: "pending" | "failed" | "blocked" | "green";
  reasons: string[];
  failedChecks: string[];
  draft: boolean;
  readyDelayMs?: number;
}

export interface Target {
  repo: string;
  pr: number;
}

export interface Gate {
  pr: number;
  head_sha: string;
  verdict: string;
  blocked_by: string[];
  may_land: boolean;
}

export type StewardProgressEvent =
  | {
      type: "wait_tick";
      attempt: number;
      head?: string;
      state: Snapshot["state"] | "retry";
      delayMs: number;
      remainingMs: number;
      reasons: string[];
    }
  | {
      type: "gate_check";
      head: string;
    }
  | {
      type: "repair_start";
      head: string;
      failedChecks: string[];
    };

const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/;
const HOST_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

export function isValidGitHubRepo(repo: string): boolean {
  if (!REPO_PATTERN.test(repo)) return false;
  const slash = repo.indexOf("/");
  const owner = repo.slice(0, slash);
  const name = repo.slice(slash + 1);
  return owner !== "." && owner !== ".." && name !== "." && name !== "..";
}

export function isValidGitHubHost(host: string): boolean {
  return host.length > 0 && host.length <= 253 && HOST_PATTERN.test(host);
}

export function resolveGitHubHost(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.GH_HOST?.trim();
  if (!raw) return "github.com";
  if (!isValidGitHubHost(raw)) {
    throw new Error("Invalid GH_HOST");
  }
  return raw.toLowerCase();
}
