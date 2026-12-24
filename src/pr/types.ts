export interface Snapshot {
  head: string;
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
