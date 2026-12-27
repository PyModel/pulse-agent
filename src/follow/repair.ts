// SPDX-License-Identifier: MIT
import { hasShellCommand } from "../util.js";
import { mkdtempSync, realpathSync, rmSync, writeFileSync, accessSync, constants } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { runProcess } from "../core/executor.js";
import type { AgentDriver } from "../drivers/types.js";
import { isProtectedDestination } from "../drivers/worktree.js";
import { hasFailureEvidence, oid, requireRepairEvidence } from "../pr/evidence.js";
import { capture } from "../pr/process.js";
import { repair } from "../pr/repair.js";
import { isValidGitHubRepo, resolveGitHubHost, type Snapshot } from "../pr/types.js";

export interface FixOptions {
  repo: string;
  pr: number;
  branch: string;
  driver: AgentDriver;
  check: string;
  job: string;
  files: string[];
  verify: string[];
}

const GIT_FLAGS = [
  "--literal-pathspecs",
  "--no-replace-objects",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "maintenance.auto=false",
  "-c",
  "gc.auto=0",
];

function environment(root: string): NodeJS.ProcessEnv {
  const home = mkdtempSync(join(root, "home-"));
  return {
    PATH: process.env.PATH?.split(":").filter(isAbsolute).join(":"),
    HOME: home,
    TMPDIR: home,
    CI: "true",
    PULSE_RUN: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_LFS_SKIP_SMUDGE: "1",
  };
}

function validate(snapshot: Snapshot, options: FixOptions) {
  const { repo, pr, branch, job, check, files, verify } = options;
  const { target } = snapshot;
  if (
    !isValidGitHubRepo(repo) ||
    resolveGitHubHost() !== "github.com" ||
    !Number.isSafeInteger(pr) ||
    pr < 1 ||
    !target ||
    !oid.safeParse(snapshot.head).success ||
    !oid.safeParse(target.baseTipOid).success ||
    !hasFailureEvidence(snapshot)
  )
    throw new Error("Expected an exact failed GitHub PR candidate");
  requireRepairEvidence(snapshot, repo, check);
  if (
    branch === target.baseBranch ||
    /^(?:main|master|HEAD)$/i.test(branch) ||
    branch.startsWith("-")
  )
    throw new Error("Refusing to publish to a protected or invalid branch");
  if (!verify.length || verify.some((command) => !hasShellCommand(command)))
    throw new Error("Supply nonempty trusted verification commands");
  if (files.some((path) => isProtectedDestination(path.split("/"))))
    throw new Error("Cannot repair CI configuration or policy");
  const workflow = /^([^/:\\\p{Cc}]+\.ya?ml):[a-zA-Z_][a-zA-Z_0-9-]*$/u.exec(job)?.[1];
  if (!workflow) throw new Error("Supply an exact workflow filename and job ID");
  return { target, workflow: ".github/workflows/" + workflow };
}

// Keep the Git identity out of the job environment. Read it before the checkout runs any code.
async function identity(signal: AbortSignal) {
  const read = async (key: string) => {
    const value = (await capture("git", ["config", "--get", key], signal)).trim();
    if (!value || /\p{Cc}/u.test(value)) throw new Error("Invalid Git identity");
    return value;
  };
  try {
    const name = await read("user.name");
    const email = await read("user.email");
    return {
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: name,
      GIT_COMMITTER_EMAIL: email,
    };
  } catch {
    signal.throwIfAborted();
    throw new Error("Configure the operator Git user.name and user.email before repair");
  }
}

// A normal fast-forward can recreate a deleted branch or undo someone else's rewind.
// Check the advertised tip during the push itself, after the final API read.
function installHeadGuard(root: string) {
  const dir = mkdtempSync(join(root, "hooks-"));
  const path = join(dir, "pre-push");
  writeFileSync(
    path,
    `#!/bin/sh
set -eu
read -r local_ref candidate remote_ref previous
test "$previous" = "$PULSE_PREVIOUS"
test "$remote_ref" = "$PULSE_BRANCH"
test "$candidate" = "$PULSE_CANDIDATE"
if read -r extra; then exit 1; fi
`,
    { flag: "wx", mode: 0o700 },
  );
  accessSync(path, constants.X_OK);
  return dir;
}

type Git = (cwd: string, ...args: string[]) => Promise<string>;

function repository(
  root: string,
  url: string,
  headRef: string,
  previous: string,
  signal: AbortSignal,
) {
  const source = join(root, "source.git");
  const env = environment(root);
  const git = (cwd: string, ...args: string[]) =>
    capture("git", [...GIT_FLAGS, ...args], signal, env, cwd);
  // Only transport repositories get GitHub credentials. The job and agent never run there.
  const online = (cwd: string, args: string[], candidate?: string) =>
    capture(
      "git",
      [
        ...GIT_FLAGS,
        "-c",
        "credential.helper=",
        "-c",
        "credential.helper=!gh auth git-credential",
        ...args,
      ],
      signal,
      {
        ...env,
        HOME: process.env.HOME,
        GH_CONFIG_DIR: process.env.GH_CONFIG_DIR,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
        GH_TOKEN: process.env.GH_TOKEN,
        GITHUB_TOKEN: process.env.GITHUB_TOKEN,
        GH_HOST: "github.com",
        GH_PROMPT_DISABLED: "1",
        GIT_ALLOW_PROTOCOL: "https",
        PULSE_BRANCH: headRef,
        PULSE_PREVIOUS: previous,
        PULSE_CANDIDATE: candidate,
      },
      cwd,
    );
  const tip = async (dir: string, ref = "HEAD") =>
    (await git(dir, "rev-parse", "--verify", ref)).trim();
  const checkout = async (name: string, ref: string, sha: string) => {
    const dir = join(root, name);
    await git(
      root,
      "clone",
      "--quiet",
      "--no-tags",
      "--no-local",
      "--single-branch",
      "--branch",
      ref,
      source,
      dir,
    );
    await git(dir, "remote", "set-url", "origin", url);
    if ((await tip(dir)) !== sha) throw new Error("Unexpected checkout revision");
    return dir;
  };

  return { source, git, tip, online, checkout, env };
}

async function createCandidate(
  repo: ReturnType<typeof repository>,
  edit: string,
  head: string,
  pr: number,
  changed: string[],
  author: NodeJS.ProcessEnv,
  signal: AbortSignal,
) {
  const { git, source, env } = repo;
  // Build the commit from the pinned parent and selected files, never the agent's index or refs.
  await git(source, "read-tree", head);
  await git(source, `--work-tree=${edit}`, "add", "--", ...changed);
  const paths = await git(source, "diff", "--cached", "--name-only", "--no-renames", "-z", head);
  if (
    paths.split("\0").filter(Boolean).sort().join("\0") !== [...changed].sort().join("\0") ||
    (await git(source, "diff", "--cached", "--summary", "--no-renames", head))
  )
    throw new Error("Unexpected file set or mode change in the candidate");
  const tree = (await git(source, "write-tree")).trim();
  const commit = oid.parse(
    (
      await capture(
        "git",
        [
          ...GIT_FLAGS,
          "commit-tree",
          tree,
          "-p",
          head,
          "-m",
          `Fix the failing check for PR #${pr}`,
        ],
        signal,
        { ...env, ...author },
        source,
      )
    ).trim(),
  );
  await git(source, "update-ref", "refs/heads/candidate", commit);

  return commit;
}

async function verifyCandidate(
  git: Git,
  clean: string,
  commit: string,
  verify: string[],
  jobEnv: NodeJS.ProcessEnv,
  signal: AbortSignal,
) {
  for (const [index, command] of verify.entries()) {
    const result = await runProcess("bash", ["-eo", "pipefail", "-c", command], {
      signal,
      env: jobEnv,
      cwd: clean,
      timeoutMs: 30 * 60_000,
    });
    signal.throwIfAborted();
    if (result.exitCode !== 0 || result.timedOut || result.cancelled)
      throw new Error(`Verification command ${index + 1} failed (exit ${result.exitCode})`);
    if (
      (await git(clean, "rev-parse", "HEAD")).trim() !== commit ||
      (await git(
        clean,
        "status",
        "--porcelain",
        "--untracked-files=no",
        "--ignore-submodules=none",
      ))
    )
      throw new Error("Verification modified the candidate");
  }
}

export async function fixAndPush(
  snapshot: Snapshot,
  options: FixOptions,
  signal: AbortSignal,
  revalidate: () => Promise<void>,
  beforePush: (sha: string) => void,
): Promise<string> {
  signal.throwIfAborted();
  const { target, workflow } = validate(snapshot, options);
  const { repo, pr, branch, check, job, driver } = options;
  const files = [...options.files],
    verify = [...options.verify];
  const url = `https://github.com/${repo}.git`;
  const headRef = `refs/heads/${branch}`;
  const baseRef = `refs/heads/${target.baseBranch}`;
  const author = await identity(signal);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pulse-follow-")));
  try {
    const transport = repository(root, url, headRef, snapshot.head, signal);
    const { git, source, online, tip, checkout } = transport;
    await git(root, "check-ref-format", headRef);
    await git(root, "check-ref-format", baseRef);
    await git(root, "init", "-q", "--bare", "-b", "source", source);
    await online(source, [
      "fetch",
      "--quiet",
      "--no-tags",
      url,
      `${headRef}:refs/heads/source`,
      `${baseRef}:refs/heads/base`,
    ]);
    if (
      (await tip(source)) !== snapshot.head ||
      (await tip(source, "refs/heads/base")) !== target.baseTipOid
    )
      throw new Error("The remote branch or base changed before repair");
    if (
      await git(
        source,
        "diff",
        "--name-only",
        "--no-renames",
        target.baseTipOid,
        snapshot.head,
        "--",
        workflow,
      )
    )
      throw new Error("The selected workflow differs from its trusted base");
    const edit = await checkout("edit", "source", snapshot.head);
    const changed = await repair(
      snapshot,
      {
        repo,
        host: "github.com",
        check,
        job,
        files,
        driver,
        repoRoot: edit,
        beforeFix: revalidate,
        jobEnvironment: environment(root),
      },
      signal,
    );
    if (!changed.length) throw new Error("The selected failure did not reproduce");

    const commit = await createCandidate(
      transport,
      edit,
      snapshot.head,
      pr,
      changed,
      author,
      signal,
    );
    const clean = await checkout("verify", "candidate", commit);
    await verifyCandidate(git, clean, commit, verify, environment(root), signal);
    const publish = join(root, "publish.git");
    await git(root, "init", "--quiet", "--bare", publish);
    await git(publish, "fetch", "--quiet", "--no-tags", source, "refs/heads/candidate");
    if ((await tip(publish, "FETCH_HEAD")) !== commit)
      throw new Error("The verified candidate changed");
    const hooks = installHeadGuard(root);
    await revalidate();
    signal.throwIfAborted();
    beforePush(commit);
    signal.throwIfAborted();
    await online(
      publish,
      [
        "-c",
        `core.hooksPath=${hooks}`,
        "push",
        "--quiet",
        "--no-follow-tags",
        url,
        `${commit}:${headRef}`,
      ],
      commit,
    );
    return commit;
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
