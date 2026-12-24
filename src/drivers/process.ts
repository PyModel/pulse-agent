// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { runProcess } from "../core/executor.js";
import type { FixContext, FixOutcome } from "../core/models.js";
import { redact, which } from "../util.js";

export interface DriverInvocation {
  binary: string;
  timeoutSeconds: number;
  args: string[];
  stdin?: string;
  extraEnv?: Record<string, string>;
  signal?: AbortSignal;
  onStdout?: (chunk: string) => void;
  finish?: () => string;
}

const SENSITIVE_ENV_PREFIX =
  /^(?:GH_|GITHUB_|GIT_|GITLAB_|GL_|BITBUCKET_|SSH_|AWS_|GOOGLE_|AZURE_|NPM_TOKEN|NPM_CONFIG_|NODE_AUTH_TOKEN|PYPI_|CARGO_REGISTRY_|CLOUDFLARE_|RAILWAY_|DOCKER_|STRIPE_|DATABASE_URL|POSTGRES_PASSWORD|PGPASSWORD|MYSQL_PWD|REDIS_PASSWORD)/i;

const SENSITIVE_ENV_SUFFIX = /(?:_PASSWORD|_PRIVATE_KEY|_SECRET(?:_KEY)?|_AUTH_TOKEN)$/i;

const DANGEROUS_OVERRIDE_ENV =
  /^(?:PATH|HOME|XDG_CONFIG_HOME|LD_.*|DYLD_.*|NODE_OPTIONS|NODE_EXTRA_CA_CERTS|BASH_ENV|ENV|SHELLOPTS|PS4|IFS|PYTHON.*|PERL5.*|RUBYOPT|.*_PROXY|.*_BASE_URL)$/i;

const PROTECTED_CONTROL_PATHS = [
  ".github/workflows",
  ".gitlab-ci.yml",
  "bitbucket-pipelines.yml",
  ".pulse.yml",
  ".pulse.yaml",
  ".gitignore",
  ".gitattributes",
  ".githooks",
  ".husky",
];

const PROTECTED_PATHSPECS = PROTECTED_CONTROL_PATHS.map((p) => `:(icase,literal)${p}`);

export function isSensitiveEnvKey(key: string): boolean {
  return SENSITIVE_ENV_PREFIX.test(key) || SENSITIVE_ENV_SUFFIX.test(key);
}

export function isBlockedOverrideEnvKey(key: string): boolean {
  return isSensitiveEnvKey(key) || DANGEROUS_OVERRIDE_ENV.test(key);
}

export function editEnvironment(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (isSensitiveEnvKey(key)) delete env[key];
  }
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (!isBlockedOverrideEnvKey(key)) {
        env[key] = value;
      }
    }
  }
  return { ...env, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "" };
}

function hashPathEntry(h: ReturnType<typeof createHash>, label: string, full: string): void {
  h.update(`${label}\0`);
  try {
    const st = lstatSync(full);
    h.update(`${st.mode}:`);
    if (st.isSymbolicLink()) h.update(`L:${readlinkSync(full)}`);
    else if (st.isFile()) h.update(readFileSync(full));
    else if (st.isDirectory()) h.update("DIR");
  } catch {
    h.update("MISSING");
  }
  h.update("\0");
}

function hashDirectoryTree(
  h: ReturnType<typeof createHash>,
  dirPath: string,
  prefix: string,
  depth = 0,
): void {
  hashPathEntry(h, `${prefix}/`, dirPath);
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(dirPath);
  } catch {
    return;
  }
  if (!st.isDirectory() || depth >= 5) return;
  try {
    for (const name of readdirSync(dirPath).sort()) {
      const full = join(dirPath, name);
      const childPrefix = `${prefix}/${name}`;
      let childStat: ReturnType<typeof lstatSync>;
      try {
        childStat = lstatSync(full);
      } catch {
        h.update(`H:${childPrefix}\0UNREADABLE\0`);
        continue;
      }
      if (childStat.isDirectory()) {
        hashDirectoryTree(h, full, childPrefix, depth + 1);
      } else {
        hashPathEntry(h, `H:${childPrefix}`, full);
      }
    }
  } catch {
    h.update(`UNREADABLE_DIR:${prefix}\0`);
  }
}

function canonicalGitDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

function hashGitControlState(cwd: string, gitDirs: string[]): string {
  const h = createHash("sha256");
  hashPathEntry(h, "DOTGIT", join(cwd, ".git"));
  const uniqueDirs = [...new Set(gitDirs.map(canonicalGitDir))].sort();
  const singleFiles = [
    "config",
    "config.worktree",
    join("info", "exclude"),
    join("info", "attributes"),
  ];
  for (const gitDir of uniqueDirs) {
    h.update(`GITDIR:${gitDir}\0`);
    for (const rel of singleFiles) {
      hashPathEntry(h, `F:${rel}`, join(gitDir, rel));
    }
    hashDirectoryTree(h, join(gitDir, "hooks"), "HOOKS");
  }
  return h.digest("hex");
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
  // Internal git verification NEVER receives untrusted extraEnv overrides.
  const gitEnv = editEnvironment();
  const agentEnv = editEnvironment(options.extraEnv);
  const cwd = context.repoRoot;
  function remaining() {
    const ms = deadline - performance.now();
    if (ms <= 0) throw new Error(`${binary} CLI timeout after ${timeoutSeconds}s`);
    return ms;
  }
  async function git(...args: string[]) {
    const r = await runProcess(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "diff.external=",
        ...args,
      ],
      { env: gitEnv, cwd, signal, timeoutMs: remaining() },
    );
    if (r.exitCode !== 0)
      throw new Error(`Cannot verify Git worktree (${args[0]}, exit ${r.exitCode})`);
    return r.stdout;
  }
  async function snapshot() {
    const gitDirRaw = (await git("rev-parse", "--git-dir")).trim();
    const gitCommonDirRaw = (await git("rev-parse", "--git-common-dir")).trim();
    const gitDir = resolve(cwd, gitDirRaw);
    const gitCommonDir = resolve(cwd, gitCommonDirRaw);
    const gitControlState = hashGitControlState(cwd, [gitDir, gitCommonDir]);
    const head = await git("rev-parse", "--verify", "HEAD");
    const diff = await git("diff", "--binary", "--no-ext-diff", "--no-textconv", "HEAD", "--");
    const files = await git("ls-files", "--others", "--exclude-standard", "-z");
    // Only names of new files count. Existing untracked file edits alone are insufficient proof.
    const hash = createHash("sha256").update(diff).update("\0").update(files).digest("hex");
    const config = await git(
      "diff",
      "--binary",
      "--no-ext-diff",
      "--no-textconv",
      "HEAD",
      "--",
      ...PROTECTED_PATHSPECS,
    );
    // Omit --exclude-standard so a fixer cannot hide planted control files via .gitignore.
    const extra = await git("ls-files", "--others", "-z", "--", ...PROTECTED_PATHSPECS);
    if (extra) throw new Error("Untracked CI configuration requires manual review");
    return { head, hash, controlState: config, gitControlState };
  }
  try {
    const before = await snapshot();
    const result = await runProcess(binary, options.args, {
      cwd,
      env: agentEnv,
      stdin: options.stdin,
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
    if (before.gitControlState !== after.gitControlState)
      return refused("Git control files changed during fix", driverLog);
    if (before.controlState !== after.controlState)
      return refused("CI configuration changed during fix", driverLog);
    if (before.hash === after.hash) return refused("No verifiable worktree edits", driverLog);
    return { applied: true, reason: redact(reason), driverLog };
  } catch (error) {
    return refused(signal?.aborted ? `${binary} aborted` : redact(String(error)));
  }
}
