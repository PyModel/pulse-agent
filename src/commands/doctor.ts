// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import {
  constants,
  accessSync,
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { detectPlatform } from "../core/ci-detect.js";
import { parseCIConfig } from "../core/ci-parser.js";
import { ConfigError, type PulseConfig, loadConfig } from "../core/config.js";
import { runProcess } from "../core/executor.js";
import { assertContainedDirectory } from "../core/fs-guard.js";
import {
  DoctorOutputSchema,
  PROTOCOL_SCHEMA_VERSION,
  emitCommandError,
  formatValidatedJson,
} from "../core/protocol.js";
import { listBuiltinAgents, listConfiguredAgents, resolveDriverSpec } from "../drivers/registry.js";
import { redact, which } from "../util.js";
import { shouldUseAnsiColor } from "./history.js";

interface DoctorOptions {
  repo: string;
  output: string;
}

export interface DoctorInspectOptions {
  trustRepoAgents?: boolean;
  signal?: AbortSignal;
}

type CheckStatus = "pass" | "fail" | "warn" | "skip";

interface CheckResult {
  name: string;
  status: CheckStatus;
  message: string;
}

interface AgentInventory {
  available: string[];
  configured: string[];
  builtin: string[];
}

// Same palette as src/core/ui/run-ui.ts
const cGreen = "52;211;153";
const cRed = "248;113;113";
const cCyan = "122;162;247";
const cOrange = "251;191;36";

function makePalette(color: boolean) {
  return {
    fg: (rgb: string, text: string) => (color ? `\x1b[38;2;${rgb}m${text}\x1b[0m` : text),
    bold: (text: string) => (color ? `\x1b[1m${text}\x1b[22m` : text),
    dim: (text: string) => (color ? `\x1b[2m${text}\x1b[22m` : text),
  };
}

type Palette = ReturnType<typeof makePalette>;

function pad(s: string, n: number): string {
  return s.length >= n ? s.slice(0, n) : s + " ".repeat(n - s.length);
}

const STRIPPED_GIT_ENV = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
]);

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: "0" };
  for (const [k, v] of Object.entries(process.env)) {
    if (!STRIPPED_GIT_ENV.has(k) && v !== undefined) env[k] = v;
  }
  return env;
}

function checkRuntime(): CheckResult {
  const bunVersion = process.versions.bun ?? null;
  if (bunVersion) {
    const major = Number.parseInt(bunVersion.split(".")[0] ?? "0", 10);
    if (major >= 1) return { name: "Runtime", status: "pass", message: `bun ${bunVersion}` };
    return {
      name: "Runtime",
      status: "fail",
      message: `bun ${bunVersion} too old. Upgrade to bun 1.x`,
    };
  }
  const nodeMatch = process.version.match(/^v(\d+)/);
  const nodeMajor = nodeMatch ? Number.parseInt(nodeMatch[1] ?? "0", 10) : 0;
  if (nodeMajor >= 24) {
    return { name: "Runtime", status: "pass", message: `node ${process.version}` };
  }
  return {
    name: "Runtime",
    status: "fail",
    message: `node ${process.version} too old. Upgrade to node 24+ or bun 1.x`,
  };
}

async function checkGitRepo(repoRoot: string, signal?: AbortSignal): Promise<CheckResult> {
  const name = "Git repository";
  signal?.throwIfAborted();
  try {
    const git = await runProcess("git", ["rev-parse", "--show-toplevel"], {
      cwd: repoRoot,
      env: cleanGitEnv(),
      timeoutMs: 5000,
      signal,
    });
    if (signal?.aborted || git.cancelled) {
      throw signal?.reason instanceof Error ? signal.reason : new Error("Doctor check aborted");
    }
    if (git.timedOut) return { name, status: "fail", message: "Git check timed out" };
    if (git.exitCode !== 0)
      return {
        name,
        status: "fail",
        message: `Unable to verify Git repository (exit ${git.exitCode})`,
      };
    if (realpathSync(git.stdout.trimEnd()) !== realpathSync(repoRoot))
      return { name, status: "fail", message: "Expected repository root" };
    return { name, status: "pass", message: "Git worktree verified" };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { name, status: "fail", message: redact(String(error)) };
  }
}

function hasGithubWorkflowFiles(repoRoot: string): boolean {
  const gh = join(repoRoot, ".github", "workflows");
  const st = lstatSync(gh, { throwIfNoEntry: false });
  if (!st) return false;
  try {
    const contained = assertContainedDirectory(repoRoot, gh);
    return readdirSync(contained).some((f) => /\.ya?ml$/i.test(f));
  } catch {
    return false;
  }
}

function checkCIConfig(repoRoot: string): CheckResult {
  const found: string[] = [];
  if (lstatSync(join(repoRoot, ".gitlab-ci.yml"), { throwIfNoEntry: false })) found.push("gitlab");
  if (lstatSync(join(repoRoot, "bitbucket-pipelines.yml"), { throwIfNoEntry: false }))
    found.push("bitbucket");
  if (hasGithubWorkflowFiles(repoRoot)) found.push("github");
  if (found.length === 0) {
    return {
      name: "CI config",
      status: "fail",
      message: "No CI config found. Run `pulse generate` to create one",
    };
  }
  if (found.length > 1) {
    return {
      name: "CI config",
      status: "warn",
      message: `Multiple platforms detected (${found.join(", ")}). Set one to avoid ambiguity`,
    };
  }
  return { name: "CI config", status: "pass", message: `${found[0]} detected` };
}

function inspectAgents(
  config: PulseConfig | null,
  repoRoot: string,
  trustRepoAgents = true,
): {
  check: CheckResult;
  inventory: AgentInventory;
} {
  const builtin = listBuiltinAgents();
  const configured = trustRepoAgents ? listConfiguredAgents(config) : builtin;
  const available = configured.filter((name) => {
    const spec = resolveDriverSpec(name, config, undefined, { trustRepoAgents });
    return spec ? which(spec.binary, repoRoot) : false;
  });
  const check: CheckResult =
    available.length > 0
      ? { name: "Agent CLI", status: "pass", message: `${available.join(", ")} available` }
      : {
          name: "Agent CLI",
          status: "fail",
          message: `No agent CLI in PATH. Install a supported preset (${builtin.join(", ")}) or configure agents in .pulse.yml`,
        };
  return { check, inventory: { available, configured, builtin } };
}

function checkJobsParseable(repoRoot: string, ciStatus: CheckStatus): CheckResult {
  if (ciStatus === "fail") {
    return { name: "Jobs parseable", status: "skip", message: "no CI config" };
  }
  try {
    const platform = detectPlatform(repoRoot);
    const jobs = parseCIConfig(repoRoot, platform);
    if (jobs.length === 0) {
      return {
        name: "Jobs parseable",
        status: "fail",
        message: "CI config found but no jobs detected. Check YAML syntax",
      };
    }
    return { name: "Jobs parseable", status: "pass", message: `${jobs.length} jobs found` };
  } catch (err) {
    return {
      name: "Jobs parseable",
      status: "fail",
      message: `Parse error: ${(err as Error).message}`,
    };
  }
}

function checkWritePermissions(repoRoot: string): CheckResult {
  const cacheDir = join(repoRoot, ".pulse");
  try {
    const info = lstatSync(cacheDir, { throwIfNoEntry: false });
    if (info && !info.isDirectory()) throw new Error(".pulse must be a directory, not a link");
    accessSync(info ? cacheDir : repoRoot, constants.W_OK | constants.X_OK);
    return {
      name: "Write permissions",
      status: "pass",
      message: info ? ".pulse/ writable" : "Repository directory writable",
    };
  } catch (err) {
    return {
      name: "Write permissions",
      status: "fail",
      message: `Cannot write to .pulse: ${(err as Error).message}`,
    };
  }
}

function inspectPulseConfig(repoRoot: string): {
  config: PulseConfig | null;
  check: CheckResult | null;
} {
  try {
    return { config: loadConfig(repoRoot), check: null };
  } catch (err) {
    if (err instanceof ConfigError) {
      return {
        config: null,
        check: {
          name: "Pulse config",
          status: "fail",
          message: redact(err.message.split("\n")[0] ?? "Invalid .pulse.yml"),
        },
      };
    }
    throw err;
  }
}

async function runChecks(
  repoRoot: string,
  options: DoctorInspectOptions = {},
): Promise<{ results: CheckResult[]; agents: AgentInventory }> {
  options.signal?.throwIfAborted();
  const { config, check: configCheck } = inspectPulseConfig(repoRoot);
  const runtime = checkRuntime();
  const git = await checkGitRepo(repoRoot, options.signal);
  options.signal?.throwIfAborted();
  const ci = checkCIConfig(repoRoot);
  const { check: agentCheck, inventory: agents } = inspectAgents(
    config,
    repoRoot,
    options.trustRepoAgents ?? true,
  );
  const jobs = checkJobsParseable(repoRoot, ci.status);
  const perms = checkWritePermissions(repoRoot);
  const results = configCheck
    ? [runtime, git, configCheck, ci, agentCheck, jobs, perms]
    : [runtime, git, ci, agentCheck, jobs, perms];
  return { results, agents };
}

function statusIcon(s: CheckStatus, p: Palette): string {
  switch (s) {
    case "pass":
      return p.fg(cGreen, "\u2713");
    case "fail":
      return p.fg(cRed, "\u2717");
    case "warn":
      return p.fg(cOrange, "!");
    case "skip":
      return p.dim("\u00bb");
  }
}

function statusLabel(s: CheckStatus, p: Palette): string {
  switch (s) {
    case "pass":
      return p.fg(cGreen, pad("PASS", 4));
    case "fail":
      return p.fg(cRed, pad("FAIL", 4));
    case "warn":
      return p.fg(cOrange, pad("WARN", 4));
    case "skip":
      return p.dim(pad("SKIP", 4));
  }
}

function printHuman(results: CheckResult[]): void {
  const p = makePalette(shouldUseAnsiColor());
  const line = p.dim("\u2500".repeat(60));
  process.stdout.write(`\n  ${p.fg(cCyan, p.bold("PULSE"))} ${p.dim("Doctor")}\n\n`);
  process.stdout.write(`  ${line}\n`);
  for (const r of results) {
    const row = `  ${statusIcon(r.status, p)} ${statusLabel(r.status, p)}  ${p.bold(pad(r.name, 22))}${p.dim(r.message)}\n`;
    process.stdout.write(row);
  }
  process.stdout.write(`  ${line}\n`);

  const passed = results.filter((r) => r.status === "pass").length;
  const failed = results.filter((r) => r.status === "fail").length;
  const skipped = results.filter((r) => r.status === "skip").length;

  let summary: string;
  if (failed === 0) {
    summary = p.fg(cGreen, p.bold(`PULSE - All ${passed} checks passed`));
  } else {
    summary = p.fg(cRed, p.bold(`PULSE - ${failed} failed, ${passed} passed`));
  }
  const skipStr = skipped > 0 ? p.dim(`, ${skipped} skipped`) : "";
  process.stdout.write(`  ${summary}${skipStr}\n\n`);
}

export async function inspectDoctor(
  repoRoot: string,
  options: DoctorInspectOptions = {},
): Promise<{ ok: boolean; checks: CheckResult[]; agents: AgentInventory }> {
  const { results, agents } = await runChecks(repoRoot, options);
  return { ok: !results.some((r) => r.status === "fail"), checks: results, agents };
}

export async function runDoctorCommand(opts: DoctorOptions): Promise<number> {
  if (!["text", "json"].includes(opts.output)) {
    emitCommandError("text", "Expected --output text|json");
    return 2;
  }
  const repoRoot = resolve(opts.repo);
  if (!existsSync(repoRoot) || !statSync(repoRoot).isDirectory()) {
    emitCommandError(opts.output, `Error: invalid repo path: ${repoRoot}`);
    return 2;
  }

  const { ok, checks: results, agents } = await inspectDoctor(repoRoot);

  if (opts.output === "json") {
    process.stdout.write(
      `${formatValidatedJson(
        DoctorOutputSchema,
        {
          schema_version: PROTOCOL_SCHEMA_VERSION,
          ok,
          checks: results,
          agents,
        },
        true,
      )}\n`,
    );
  } else {
    printHuman(results);
  }

  return ok ? 0 : 1;
}
