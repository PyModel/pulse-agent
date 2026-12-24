// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import { runProcess } from "../core/executor.js";
import type { FixContext, FixOutcome } from "../core/models.js";
import { redact, which } from "../util.js";

interface DriverInvocation {
  binary: string;
  timeoutSeconds: number;
  args: string[];
  signal?: AbortSignal;
  onStdout?: (chunk: string) => void;
  finish?: () => string;
}

function editEnvironment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      /^(?:GH_|GITHUB_|GIT_|SSH_|AWS_|GOOGLE_|AZURE_|NPM_TOKEN|CLOUDFLARE_|RAILWAY_|DOCKER_)/i.test(
        key,
      )
    )
      delete env[key];
  }
  return { ...env, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "" };
}

export async function invokeFixer(
  context: FixContext,
  options: DriverInvocation,
): Promise<FixOutcome> {
  const { binary, timeoutSeconds, signal } = options;
  const refused = (reason: string, driverLog = "") => ({ applied: false, reason, driverLog });
  if (signal?.aborted) return refused(`${binary} aborted before start`);
  if (!which(binary)) return refused(`${binary} CLI not found in PATH`);
  const deadline = performance.now() + timeoutSeconds * 1000;
  const env = editEnvironment();
  const cwd = context.repoRoot;
  function remaining() {
    const ms = deadline - performance.now();
    if (ms <= 0) throw new Error(`${binary} CLI timeout after ${timeoutSeconds}s`);
    return ms;
  }
  async function git(...args: string[]) {
    const r = await runProcess("git", args, { env, cwd, signal, timeoutMs: remaining() });
    if (r.exitCode !== 0)
      throw new Error(`Cannot verify Git worktree (${args[0]}, exit ${r.exitCode})`);
    return r.stdout;
  }
  async function snapshot() {
    const head = await git("rev-parse", "--verify", "HEAD");
    const diff = await git("diff", "--binary", "--no-ext-diff", "--no-textconv", "HEAD", "--");
    const files = await git("ls-files", "--others", "--exclude-standard", "-z");
    // Only names of new files count. Existing untracked file edits alone are insufficient proof.
    const hash = createHash("sha256").update(diff).update("\0").update(files).digest("hex");
    const controls = [
      ".github/workflows",
      ".gitlab-ci.yml",
      "bitbucket-pipelines.yml",
      ".pulse.yml",
    ];
    const config = await git(
      "diff",
      "--binary",
      "--no-ext-diff",
      "--no-textconv",
      "HEAD",
      "--",
      ...controls,
    );
    const extra = await git("ls-files", "--others", "--exclude-standard", "-z", "--", ...controls);
    if (extra) throw new Error("Untracked CI configuration requires manual review");
    return { head, hash, controlState: config };
  }
  try {
    const before = await snapshot();
    const result = await runProcess(binary, options.args, {
      cwd,
      env,
      signal,
      timeoutMs: remaining(),
      onStdout: options.onStdout,
    });
    const driverLog = redact(result.stdout + result.stderr).slice(-2000);
    if (result.cancelled) return refused(`${binary} aborted`, driverLog);
    if (result.timedOut)
      return refused(`${binary} CLI timeout after ${timeoutSeconds}s`, driverLog);
    if (result.exitCode !== 0) return refused(`${binary} exited ${result.exitCode}`, driverLog);
    const reason = options.finish?.() || `${binary} CLI completed`;
    const after = await snapshot();
    if (before.head !== after.head) return refused("HEAD changed during fix", driverLog);
    if (before.controlState !== after.controlState)
      return refused("CI configuration changed during fix", driverLog);
    if (before.hash === after.hash) return refused("No verifiable worktree edits", driverLog);
    return { applied: true, reason: redact(reason), driverLog };
  } catch (error) {
    return refused(signal?.aborted ? `${binary} aborted` : redact(String(error)));
  }
}
