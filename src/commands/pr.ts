// SPDX-License-Identifier: MIT
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { Command } from "commander";
import { DEFAULT_MAX_TEXT_BYTES, readBoundedFile } from "../core/fs-guard.js";
import {
  ErrorOutputSchema,
  GateVerdictOutputSchema,
  PROTOCOL_SCHEMA_VERSION,
  PrOutputSchema,
  formatValidatedJson,
} from "../core/protocol.js";
import { createDriver, isValidAgentName, listBuiltinAgents } from "../drivers/registry.js";
import { checkName, requireRepairEvidence, revalidateFailure } from "../pr/evidence.js";
import {
  InputError,
  fetchPrState,
  healthAsync,
  policyChainAsync,
  setupAsync,
  verifyPr,
} from "../pr/gate-engine.js";
import { checkGate, evaluateOfflineGate } from "../pr/gate.js";
import { waitForEvent } from "../pr/process.js";
import { observe } from "../pr/provider.js";
import { repair } from "../pr/repair.js";
import { steward } from "../pr/steward.js";
import { type StewardProgressEvent, isValidGitHubRepo, resolveGitHubHost } from "../pr/types.js";
import { redact } from "../util.js";

const STRICT_NON_NEGATIVE_NUM_RE = /^\d+(?:\.\d+)?$/;
const STRICT_POSITIVE_INT_RE = /^\d+$/;

function parseNonNegativeNumber(val: string, flag: string): number {
  const trimmed = val.trim();
  if (!STRICT_NON_NEGATIVE_NUM_RE.test(trimmed)) {
    throw new InputError([`Expected ${flag} to be a non-negative number`]);
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) {
    throw new InputError([`Expected ${flag} to be a non-negative number`]);
  }
  return n;
}

function parsePositiveInt(val: string, flag: string): number {
  const trimmed = val.trim();
  if (!STRICT_POSITIVE_INT_RE.test(trimmed)) {
    throw new InputError([`Expected ${flag} to be a positive integer`]);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new InputError([`Expected ${flag} to be a positive integer`]);
  }
  return n;
}

function collectRepeatable(val: string, prev: string[]): string[] {
  prev.push(val);
  return prev;
}

function requireExistingDir(rawDir: string, flag: string): string {
  const dir = resolve(rawDir);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new InputError([`Invalid ${flag} directory: ${dir}`]);
  }
  return dir;
}

async function supervised(work: (signal: AbortSignal) => Promise<number>) {
  const controller = new AbortController();
  const handlers = (
    [
      ["SIGINT", 130],
      ["SIGTERM", 143],
      ["SIGHUP", 129],
    ] as const
  ).map(([sig, code]) => {
    const abort = () => {
      process.exitCode = code;
      controller.abort(new Error(sig));
    };
    process.on(sig, abort);
    return () => process.off(sig, abort);
  });
  try {
    const code = await work(controller.signal);
    if (!controller.signal.aborted) process.exitCode = code;
  } catch (error) {
    console.error(
      formatValidatedJson(ErrorOutputSchema, {
        schema_version: PROTOCOL_SCHEMA_VERSION,
        status: "error",
        message: redact(error instanceof Error ? error.message : "Unexpected error"),
      }),
    );
    if (!controller.signal.aborted) process.exitCode = 2;
  } finally {
    for (const remove of handlers) remove();
  }
}

function repairDriver(opts: {
  fix?: string;
  agentCmd?: string;
  check?: string;
  files?: string[];
  job?: string;
}) {
  const hasRepairFlag = Boolean(
    opts.fix || opts.agentCmd || opts.check || opts.job || opts.files?.length,
  );
  if (!hasRepairFlag) return null;
  const agentName = opts.fix || (opts.agentCmd ? "custom" : "");
  if (agentName && !isValidAgentName(agentName)) {
    throw new Error(`Invalid agent name: ${agentName}`);
  }
  // PR repair never executes untrusted repository-defined .pulse.yml agents.
  const driver = agentName
    ? createDriver(agentName, null, opts.agentCmd, { trustRepoAgents: false })
    : null;
  if (!driver || !opts.check || !opts.job || !opts.files?.length) {
    throw new Error(
      `Repair requires --fix <agent> (${listBuiltinAgents().join("|")} or --agent-cmd) --check NAME --job FILE:ID --files PATH`,
    );
  }
  return driver;
}

function parseTarget(repo: string, number: string) {
  const pr = Number(number);
  if (!isValidGitHubRepo(repo) || !/^\d+$/.test(number) || !Number.isSafeInteger(pr) || pr < 1) {
    throw new Error("Expected owner/repo and positive PR number");
  }
  return pr;
}

function validateSubscription(opts: { subscription?: string; wait: number }) {
  if (
    opts.subscription !== undefined &&
    (!opts.wait || !/^[a-zA-Z0-9_-]+$/.test(opts.subscription))
  )
    throw new Error("An existing subscription ID and --wait are required");
}

function readBoundedStdin(maxBytes: number, signal: AbortSignal): Promise<string> {
  return new Promise((resolveDone, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onError);
      fn();
    };
    const onAbort = () =>
      done(() => {
        process.stdin.pause();
        reject(new Error("aborted"));
      });
    const onError = (err: Error) => done(() => reject(new InputError([`input: ${err.message}`])));
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBytes) {
        process.stdin.pause();
        return done(() => reject(new InputError([`input: stdin exceeds ${maxBytes} byte limit`])));
      }
      chunks.push(buf);
    };
    const onEnd = () => done(() => resolveDone(Buffer.concat(chunks, total).toString("utf8")));
    signal.addEventListener("abort", onAbort, { once: true });
    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
    process.stdin.once("error", onError);
    process.stdin.resume();
  });
}

async function readGateInput(input: string, signal: AbortSignal): Promise<string> {
  if (input === "-") {
    return readBoundedStdin(DEFAULT_MAX_TEXT_BYTES, signal);
  }
  try {
    return readBoundedFile(resolve(input), DEFAULT_MAX_TEXT_BYTES);
  } catch (err) {
    throw new InputError([`input: ${err instanceof Error ? err.message : String(err)}`]);
  }
}

async function runGateDecide(
  input: string,
  opts: { verifyPr?: boolean; repo?: string },
  signal: AbortSignal,
): Promise<number> {
  const raw = await readGateInput(input, signal);
  const baseVerdict = evaluateOfflineGate(raw);
  let outputVerdict: Record<string, unknown> = { ...baseVerdict };
  if (opts.verifyPr) {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const prNum = parsed.pr;
    if (typeof prNum !== "number" || !Number.isSafeInteger(prNum) || prNum < 1) {
      throw new InputError(["--verify-pr requires a positive integer 'pr' field in evidence"]);
    }
    const repoDir = requireExistingDir(opts.repo ?? ".", "--repo");
    const env: NodeJS.ProcessEnv = { ...process.env, GH_PROMPT_DISABLED: "1" };
    if (typeof parsed.repo === "string" && isValidGitHubRepo(parsed.repo)) {
      const host = resolveGitHubHost(process.env);
      env.GH_HOST = host;
      env.GH_REPO = `${host}/${parsed.repo}`;
    }
    const state = await fetchPrState(repoDir, prNum, signal, env);
    outputVerdict = { ...verifyPr(parsed, baseVerdict, state) };
  }
  console.log(
    formatValidatedJson(
      GateVerdictOutputSchema,
      { schema_version: PROTOCOL_SCHEMA_VERSION, ...outputVerdict },
      false,
    ),
  );
  return outputVerdict.may_land === true ? 0 : 1;
}

function registerGateSubcommands(program: Command): void {
  const gateCmd = program
    .command("gate")
    .description(
      "Evaluate Autonomous PR approval gates, policy chains, revert health, and setup (pure TypeScript)",
    );

  gateCmd
    .command("decide <input>", { isDefault: true })
    .description("Evaluate local Autonomous PR evidence (offline by default; pass - for stdin)")
    .option("--verify-pr", "Verify approvals and draft state against live GitHub PR", false)
    .option("--repo <path>", "Repository root for live PR verification", ".")
    .action((input: string, opts: { verifyPr?: boolean; repo?: string }) =>
      supervised((signal) => runGateDecide(input, opts, signal)),
    );

  gateCmd
    .command("health")
    .description("Compute revert rate and check the outcomes ledger tripwire")
    .option("--repo <path>", "Repository directory", ".")
    .option("--branch <name>", "Branch name", "main")
    .option("--ref <ref>", "Git ref to read history and ledger from")
    .option("--since <when>", "Start timestamp or relative window", "30 days ago")
    .option("--until <when>", "End timestamp")
    .option("--outcomes <path>", "Path to outcomes JSONL ledger")
    .option("--max-per-1000 <n>", "Maximum reverts per 1,000 merges", (v) =>
      parseNonNegativeNumber(v, "--max-per-1000"),
    )
    .option(
      "--min-merges <n>",
      "Minimum merges before judging rate",
      (v) => parsePositiveInt(v, "--min-merges"),
      1,
    )
    .action((opts) =>
      supervised(async (signal) => {
        const repoRoot = requireExistingDir(opts.repo, "--repo");
        const report = await healthAsync(
          {
            repo: repoRoot,
            branch: opts.branch,
            since: opts.since,
            until: opts.until,
            outcomes: opts.outcomes,
            maxPer1000: opts.maxPer1000,
            minMerges: opts.minMerges,
            ref: opts.ref,
          },
          signal,
        );
        console.log(JSON.stringify({ schema_version: PROTOCOL_SCHEMA_VERSION, ...report }));
        return report.tripwire ? 1 : 0;
      }),
    );

  gateCmd
    .command("policy-chain <paths...>")
    .description("Resolve applicable POLICY.md files for one or more repository paths")
    .option("--root <path>", "Repository root directory", ".")
    .option("--ref <ref>", "Optional git ref (e.g. origin/main)")
    .action((paths: string[], opts: { root: string; ref?: string }) =>
      supervised(async (signal) => {
        const repoRoot = requireExistingDir(opts.root, "--root");
        const result = await policyChainAsync(repoRoot, paths, opts.ref ?? null, signal);
        console.log(JSON.stringify({ schema_version: PROTOCOL_SCHEMA_VERSION, ...result }));
        return 0;
      }),
    );

  gateCmd
    .command("setup")
    .description("Inspect what a repository still needs before zero-human landing")
    .option("--repo <path>", "Repository directory", ".")
    .option("--ref <ref>", "Target ref", "origin/main")
    .option("--since <when>", "Lookback window", "30 days ago")
    .action((opts: { repo: string; ref: string; since: string }) =>
      supervised(async (signal) => {
        const repoRoot = requireExistingDir(opts.repo, "--repo");
        const report = await setupAsync(repoRoot, opts.ref, opts.since, signal);
        console.log(JSON.stringify({ schema_version: PROTOCOL_SCHEMA_VERSION, ...report }));
        return report.ready ? 0 : 1;
      }),
    );
}

function emitPrProgress(repo: string, pr: number, event: StewardProgressEvent): void {
  console.log(
    JSON.stringify({
      schema_version: PROTOCOL_SCHEMA_VERSION,
      timestamp: new Date().toISOString(),
      repo,
      pr,
      ...event,
    }),
  );
}

interface PrActionOptions {
  expectHead?: string;
  requireCheck: string[];
  wait: number;
  subscription?: string;
  gate?: string;
  repo?: string;
  output: string;
  fix?: string;
  agentCmd?: string;
  check?: string;
  job?: string;
  files: string[];
}

async function runPrAction(
  repo: string,
  number: string,
  opts: PrActionOptions,
  signal: AbortSignal,
): Promise<number> {
  if (opts.output !== "json" && opts.output !== "ndjson") {
    throw new InputError(["Expected --output json|ndjson"]);
  }
  const pr = parseTarget(repo, number);
  const driver = repairDriver(opts);
  validateSubscription(opts);
  if (opts.subscription && resolveGitHubHost() !== "github.com")
    throw new InputError(["GitHub event subscriptions require github.com"]);
  const repoDir = opts.repo !== undefined ? requireExistingDir(opts.repo, "--repo") : undefined;
  const gateOpts = repoDir ? { root: repoDir } : undefined;
  const { subscription, gate: gatePath, check, job } = opts;
  if (opts.requireCheck.some((name) => !checkName.safeParse(name).success))
    throw new InputError(["Expected a nonempty check name without control characters"]);
  const read = (s: AbortSignal) => observe(repo, pr, s, opts.requireCheck);
  const result = await steward(
    {
      event: subscription ? (ms, s) => waitForEvent(subscription, ms, s) : undefined,
      observe: read,
      gate: gatePath
        ? (head, s) => checkGate({ repo, pr }, head, gatePath, s, gateOpts)
        : undefined,
      repair:
        driver && check && job
          ? async (snapshot, s) => {
              requireRepairEvidence(snapshot, repo, check);
              return repair(
                snapshot,
                {
                  repo,
                  driver,
                  check,
                  job,
                  files: opts.files,
                  repoRoot: repoDir,
                  beforeFix: async (signal) =>
                    revalidateFailure(snapshot, await read(signal), check),
                },
                s,
              );
            }
          : undefined,
      onEvent: opts.output === "ndjson" ? (event) => emitPrProgress(repo, pr, event) : undefined,
    },
    opts.wait,
    signal,
    { expectedHead: opts.expectHead },
  );
  console.log(
    formatValidatedJson(PrOutputSchema, {
      schema_version: PROTOCOL_SCHEMA_VERSION,
      repo,
      pr,
      ...result,
    }),
  );
  return result.status === "ready" ? 0 : 1;
}

export function registerPr(program: Command) {
  registerGateSubcommands(program);

  program
    .command("pr <repository> <number>")
    .description(
      "Observe GitHub checks, verify policy, or reproduce and fix a specific check locally",
    )
    .option(
      "--wait <seconds>",
      "Bound the CI wait including final confirmation",
      (v) => parseNonNegativeNumber(v, "--wait"),
      0,
    )
    .option("--expect-head <sha>", "Stop as stale if the PR head differs from this commit")
    .option(
      "--require-check <name>",
      "Require this check in addition to GitHub rules (repeatable)",
      collectRepeatable,
      [],
    )
    .option("--subscription <id>", "Wake bounded waits from an existing gh event subscription")
    .option("--gate <path>", "Trusted policy evidence JSON for this repository and head")
    .option("--repo <path>", "Local repository directory for repair and gate verification")
    .option("--output <format>", "Output format (json|ndjson)", "json")
    .option(
      "--fix <agent>",
      "Repair a reproduced failure in a trusted clean checkout (built-in preset, or custom with --agent-cmd)",
    )
    .option(
      "--agent-cmd <spec>",
      "Inline CLI agent command template or JSON spec (e.g. 'my-agent --fix {prompt}')",
    )
    .option("--check <name>", "Exact remote check name")
    .option("--job <workflow:job>", "Trusted workflow filename and exact job id")
    .option(
      "--files <path>",
      "Allowed tracked source path for the local edit (repeatable)",
      collectRepeatable,
      [],
    )
    .action((repo: string, number: string, opts: PrActionOptions) =>
      supervised((signal) => runPrAction(repo, number, opts, signal)),
    );
}
