// SPDX-License-Identifier: MIT
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GenericCliDriver } from "../../src/drivers/generic.js";
import { fixAndPush, type FixOptions } from "../../src/follow/repair.js";
import type { Snapshot } from "../../src/pr/types.js";

const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
let root: string;
let remote: string;
let work: string;
let snapshot: Snapshot;
let plan: FixOptions;
const revalidate = vi.fn(async () => {});
const intent = vi.fn((sha: string) => writeFileSync(join(root, "intent"), sha));
const run = (signal = new AbortController().signal) =>
  fixAndPush(snapshot, plan, signal, revalidate, intent);
const tip = () => git(remote, "rev-parse", "refs/heads/topic");
const workflow = ".github/workflows/ci.yml";
const absent =
  'test -z "${GH_TOKEN-}${GITHUB_TOKEN-}${PRIVATE_API_KEY-}${SSH_AUTH_SOCK-}" && test ! -e "$HOME/.marker"';

beforeEach(() => {
  vi.clearAllMocks();
  root = realpathSync(mkdtempSync(join(tmpdir(), "pulse-follow-test-")));
  work = join(root, "source");
  remote = join(root, "origin.git");
  for (const path of ["source/.github/workflows", "bin", "tmp"])
    mkdirSync(join(root, path), { recursive: true });
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  writeFileSync(join(root, ".gitconfig"), "[user]\nname = Test\nemail = test@example.invalid\n");
  writeFileSync(join(root, ".marker"), "");
  // Redirect only the intended GitHub transport to a real local remote. Never contact a network.
  writeFileSync(
    join(root, "bin/git"),
    `#!/bin/bash
set -eu
args=()
for arg in "$@"; do
  case "$arg" in
    https://github.com/owner/demo.git)
      if [[ " $* " == *" push "* ]]; then
        test -s "${root}/intent" || exit 72
        echo push >> "${root}/sent"
        test ! -e "${root}/refuse" || exit 73
      fi
      if [[ " $* " == *" push "* || " $* " == *" fetch "* ]]; then arg="${remote}"; fi;;
    *://*) exit 74;;
  esac
  args+=("$arg")
done
export GIT_ALLOW_PROTOCOL=file
exec "${realGit}" "\${args[@]}"
`,
    { mode: 0o755 },
  );
  vi.stubEnv("PATH", join(root, "bin") + ":" + process.env.PATH);
  vi.stubEnv("HOME", root);
  vi.stubEnv("TMPDIR", join(root, "tmp"));
  vi.stubEnv("GH_HOST", "github.com");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(root, ".gitconfig"));
  vi.stubEnv("GH_TOKEN", "test-only");
  vi.stubEnv("GITHUB_TOKEN", "test-only");
  vi.stubEnv("PRIVATE_API_KEY", "test-only");
  vi.stubEnv("SSH_AUTH_SOCK", "test-only");
  git(root, "init", "--bare", "-q", "-b", "main", remote);
  git(work, "init", "-q", "-b", "main");
  writeFileSync(
    join(work, workflow),
    `jobs:
  unit:
    steps:
      - run: |
          ${absent} || exit 126
          grep -qx good value.txt
`,
  );
  writeFileSync(join(work, "value.txt"), "good\n");
  writeFileSync(join(work, "other.txt"), "keep\n");
  git(work, "add", ".");
  git(work, "commit", "-qm", "base");
  git(work, "push", "-q", remote, "main");
  const base = git(work, "rev-parse", "HEAD");
  git(work, "switch", "-qc", "topic");
  writeFileSync(join(work, "value.txt"), "broken\n");
  git(work, "commit", "-qam", "regression");
  git(work, "push", "-q", remote, "topic");
  const head = tip();
  snapshot = {
    head,
    state: "failed",
    draft: false,
    failedChecks: ["Verify"],
    reasons: [],
    target: { baseBranch: "main", baseTipOid: base, baseRefOid: base, headRepo: "owner/demo" },
    evidence: {
      required: ["Verify"],
      approvalIds: [],
      reviewDecision: null,
      checks: [
        {
          name: "Verify",
          conclusion: "FAILURE",
          event: "pull_request",
          runId: "1",
          runAttempt: 2,
          checkRunId: "CR1",
          commitOid: head,
        },
      ],
    },
  };
  plan = {
    repo: "owner/demo",
    pr: 1,
    branch: "topic",
    check: "Verify",
    job: "ci.yml:unit",
    files: ["value.txt"],
    verify: [absent, "grep -qx good value.txt", `git rev-parse HEAD > "${root}/verified"`],
    driver: {
      name: "fixture",
      onOutput: null,
      async fix(ctx) {
        expect(revalidate).toHaveBeenCalledTimes(1);
        writeFileSync(join(ctx.repoRoot, "value.txt"), "good\n");
        return { applied: true, reason: "fixed", driverLog: "" };
      },
    },
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("reproduces, revalidates, edits, verifies the new commit, journals and publishes that commit once", async () => {
  const head = await run();
  expect(head).not.toBe(snapshot.head);
  expect(tip()).toBe(head);
  expect(git(remote, "rev-parse", head + "^")).toBe(snapshot.head);
  expect(git(remote, "show", head + ":value.txt")).toBe("good");
  expect(git(remote, "diff", "--name-only", snapshot.head, head)).toBe("value.txt");
  expect(git(remote, "rev-parse", "main")).toBe(snapshot.target?.baseTipOid);
  expect(readFileSync(join(root, "verified"), "utf8").trim()).toBe(head);
  expect(revalidate).toHaveBeenCalledTimes(2);
  expect(intent).toHaveBeenCalledExactlyOnceWith(head);
  expect(readFileSync(join(root, "sent"), "utf8")).toBe("push\n");
});

it("keeps the GitHub transport credentials out of the editor subprocess", async () => {
  plan.driver = new GenericCliDriver({
    name: "fixture",
    binary: "bash",
    readOnlyArgs: [],
    fixArgs: [
      "-ec",
      'test -z "${GH_TOKEN-}${GITHUB_TOKEN-}${SSH_AUTH_SOCK-}" && echo good > value.txt',
    ],
  });
  const head = await run();
  expect(tip()).toBe(head);
  expect(git(remote, "show", head + ":value.txt")).toBe("good");
});

it.each([[], ["  "], ["false"], ["echo bad > value.txt"]])(
  "never publishes missing, failed, or mutating verification %#",
  async (...commands) => {
    plan.verify = commands;
    await expect(run()).rejects.toThrow();
    expect(tip()).toBe(snapshot.head);
    expect(intent).not.toHaveBeenCalled();
  },
);

it("refuses additional agent edits", async () => {
  plan.driver.fix = async (ctx) => {
    writeFileSync(join(ctx.repoRoot, "value.txt"), "good\n");
    writeFileSync(join(ctx.repoRoot, "other.txt"), "unrequested\n");
    return { applied: true, reason: "changed", driverLog: "" };
  };
  await expect(run()).rejects.toThrow();
  expect(tip()).toBe(snapshot.head);
  expect(intent).not.toHaveBeenCalled();
});

it("refuses an altered reproduction workflow before it can run", async () => {
  writeFileSync(
    join(work, workflow),
    `jobs:\n  unit:\n    steps:\n      - run: touch "${root}/executed"\n`,
  );
  git(work, "commit", "-qam", "change workflow");
  git(work, "push", "-q", remote, "topic");
  snapshot.head = tip();
  snapshot.evidence!.checks[0]!.commitOid = snapshot.head;
  await expect(run()).rejects.toThrow(/workflow/i);
  expect(existsSync(join(root, "executed"))).toBe(false);
  expect(revalidate).not.toHaveBeenCalled();
});

it("stops before edit when the observed attempt changes", async () => {
  revalidate.mockRejectedValueOnce(new Error("check replaced"));
  const fix = vi.spyOn(plan.driver, "fix");
  await expect(run()).rejects.toThrow(/check replaced/);
  expect(fix).not.toHaveBeenCalled();
  expect(intent).not.toHaveBeenCalled();
});

it("stops before journaling if review or branch evidence changes after the fix", async () => {
  revalidate.mockResolvedValueOnce().mockRejectedValueOnce(new Error("branch changed"));
  await expect(run()).rejects.toThrow(/branch changed/);
  expect(intent).not.toHaveBeenCalled();
  expect(tip()).toBe(snapshot.head);
});

it("does not push when intent cannot be persisted", async () => {
  intent.mockImplementationOnce(() => {
    throw new Error("no journal");
  });
  await expect(run()).rejects.toThrow(/no journal/);
  expect(tip()).toBe(snapshot.head);
  expect(existsSync(join(root, "sent"))).toBe(false);
});

it("never replays a push after transport failure", async () => {
  writeFileSync(join(root, "refuse"), "");
  await expect(run()).rejects.toThrow();
  expect(readFileSync(join(root, "sent"), "utf8")).toBe("push\n");
  expect(tip()).toBe(snapshot.head);
});

it("does not overwrite a rewind between revalidation and the Git transport handshake", async () => {
  intent.mockImplementationOnce((sha) => {
    writeFileSync(join(root, "intent"), sha);
    git(remote, "update-ref", "refs/heads/topic", snapshot.target!.baseTipOid, snapshot.head);
  });
  await expect(run()).rejects.toThrow();
  expect(tip()).toBe(snapshot.target?.baseTipOid);
  expect(readFileSync(join(root, "sent"), "utf8")).toBe("push\n");
});

it("aborts before sending a push even when interrupted inside the journal callback", async () => {
  const control = new AbortController();
  intent.mockImplementationOnce(() => control.abort(new Error("stopped")));
  await expect(run(control.signal)).rejects.toThrow(/stopped/);
  expect(existsSync(join(root, "sent"))).toBe(false);
  expect(tip()).toBe(snapshot.head);
});

it("refuses a different branch tip before reproduction and does not call the agent", async () => {
  snapshot.head = "0".repeat(40);
  snapshot.evidence!.checks[0]!.commitOid = snapshot.head;
  const fix = vi.spyOn(plan.driver, "fix");
  await expect(run()).rejects.toThrow(/branch or base changed/);
  expect(fix).not.toHaveBeenCalled();
  expect(intent).not.toHaveBeenCalled();
});

it("rejects protected paths and untrusted targets before repair", async () => {
  for (const files of [["POLICY.md"], ["nested/POLICY.md"], [".pulse.yml"], ["Jenkinsfile"]])
    await expect(
      fixAndPush(snapshot, { ...plan, files }, new AbortController().signal, revalidate, intent),
    ).rejects.toThrow(/CI configuration or policy/);
  plan.branch = "main";
  await expect(run()).rejects.toThrow(/protected or invalid branch/);
  plan.branch = "topic";
  snapshot.target!.headRepo = "another/demo";
  await expect(run()).rejects.toThrow(/same-repository/);
  expect(intent).not.toHaveBeenCalled();
});
