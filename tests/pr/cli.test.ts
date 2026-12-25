import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const cli = resolve("src/cli.ts");
const example = JSON.parse(
  readFileSync("vendor/autonomous-pr/assets/gate-input.example.json", "utf8"),
);
let cwd: string;
let head: string;
const file = (name: string) => join(cwd, name);
const write = (name: string, text: string) => writeFileSync(file(name), text, { mode: 0o700 });
const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
function invoke(args: string[], extra: Record<string, string> = {}) {
  const result = spawnSync("bun", [cli, "pr", "owner/demo", "123", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 4000,
    env: {
      PATH: `${cwd}:${process.env.PATH}`,
      HOME: cwd,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      ...extra,
    },
  });
  if (result.error) throw result.error;
  return { code: result.status, output: JSON.parse(result.stdout || result.stderr) };
}
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "pulse-integration-"));
  mkdirSync(file(".github/workflows"), { recursive: true });
  write(
    ".github/workflows/ci.yml",
    "jobs:\n  unit:\n    steps:\n      - run: grep -qx good value.txt\n",
  );
  write("value.txt", "bad\n");
  write(
    "node",
    `#!/bin/sh
case "$1" in
  *shepherd-worker*) ;;
  *) exit 99 ;;
esac
cat "$HOME/snapshot"
`,
  );
  write(
    "gh",
    `#!/bin/sh
test "$GH_REPO" = github.com/owner/demo && test "$1 $2 $3" = "pr view 123" || exit 99
printf '{"isDraft":false,"headRefOid":"%s","reviews":[]}' "$(git rev-parse HEAD)"
`,
  );
  write(
    "codex",
    `#!/bin/sh
echo good > value.txt
`,
  );
  write(".gitignore", "snapshot\nevidence\n");
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/owner/demo.git");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-qm",
    "fixture",
  );
  head = git("rev-parse", "HEAD");
  write(
    "evidence",
    JSON.stringify({
      ...example,
      head_sha: head,
      repo: "owner/demo",
      signals: Object.fromEntries(
        Object.entries(example.signals).map(([k, v]) => [k, { ...(v as object), sha: head }]),
      ),
    }),
  );
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));
function remote(success: boolean, sha = head) {
  write(
    "snapshot",
    JSON.stringify({
      repo: "owner/demo",
      pr: 123,
      headSha: sha,
      state: "OPEN",
      isDraft: false,
      status: success ? "READY" : "FAILING",
      action: success ? "cancel" : "triage",
      reason: "ready-delay-elapsed",
      mergeStatus: "CLEAN",
      mergeStateStatus: "CLEAN",
      reviewDecision: "APPROVED",
      blockingBotReviewInProgress: false,
      branchProtection: null,
      mergeRequirements: {
        approvals: { current: 1, requiredCount: 1 },
        conversationsResolved: { resolved: true, unresolvedCount: 0 },
        requiredStatusChecks: { contexts: ["unit"] },
      },
      checks: [{ name: "unit", runId: "1234", conclusion: success ? "SUCCESS" : "FAILURE" }],
      summary: { passing: success ? 1 : 0, queued: 0, inProgress: 0 },
    }),
  );
}
const fix = ["--fix", "codex", "--check", "unit", "--job", "ci.yml:unit", "--files", "value.txt"];
it("reproduces a failed local command, edits, verifies and leaves the PR red", () => {
  remote(false);
  const response = invoke(fix);
  expect(response, JSON.stringify(response)).toMatchObject({
    code: 1,
    output: { status: "local_candidate", files: ["value.txt"] },
  });
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(git("status", "--porcelain")).toBe("M value.txt");
  expect(readFileSync(file("value.txt"), "utf8")).toBe("good\n");
  expect(existsSync(file(".pulse.lock"))).toBe(false);
});
it("blocks stale and dirty repair attempts without losing local work", () => {
  remote(false, "d".repeat(40));
  expect(invoke(fix).code).toBe(2);
  remote(false);
  write("value.txt", "user edit");
  expect(invoke(fix).code).toBe(2);
  expect(readFileSync(file("value.txt"), "utf8")).toBe("user edit");
  expect(existsSync(file(".pulse.lock"))).toBe(false);
});
it("requires current policy and verifies it against the selected repository", () => {
  remote(true);
  expect(invoke([])).toMatchObject({ code: 1, output: { status: "gate_required" } });
  expect(invoke(["--gate", "evidence"])).toMatchObject({ code: 0, output: { status: "ready" } });
  const data = JSON.parse(readFileSync(file("evidence"), "utf8"));
  write("evidence", JSON.stringify({ ...data, repo: "other/demo" }));
  expect(invoke(["--gate", "evidence"]).code).toBe(2);
});
it("rejects a different origin even when both repositories have the same commit", () => {
  remote(false);
  git("remote", "set-url", "origin", "https://github.com/other/demo.git");
  expect(invoke(fix)).toMatchObject({ code: 2, output: { status: "error" } });
  expect(readFileSync(file("value.txt"), "utf8")).toBe("bad\n");
});
it("rejects invalid --wait strings, dot-segment repos, and preserves positional args with repeatable --files (R12, R13, R88)", () => {
  const emptyWait = invoke(["--wait", ""]);
  expect(emptyWait.code).toBe(2);
  expect(emptyWait.output).toMatchObject({ status: "error" });

  const sciWait = invoke(["--wait", "1e2"]);
  expect(sciWait.code).toBe(2);
  expect(sciWait.output).toMatchObject({ status: "error" });

  const dotRepo = spawnSync("bun", [cli, "pr", "owner/..", "123"], {
    cwd,
    encoding: "utf8",
    timeout: 4000,
  });
  expect(dotRepo.status).toBe(2);
  expect(JSON.parse(dotRepo.stderr)).toMatchObject({ status: "error" });

  // Repeatable --files placed before <repository> <number> does not swallow positional args
  remote(false);
  const beforePositional = spawnSync(
    "bun",
    [
      cli,
      "pr",
      "--fix",
      "codex",
      "--check",
      "unit",
      "--job",
      "ci.yml:unit",
      "--files",
      "value.txt",
      "owner/demo",
      "123",
    ],
    {
      cwd,
      encoding: "utf8",
      timeout: 4000,
      env: {
        PATH: `${cwd}:${process.env.PATH}`,
        HOME: cwd,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      },
    },
  );
  expect(beforePositional.status, beforePositional.stderr).toBe(1);
  expect(JSON.parse(beforePositional.stdout)).toMatchObject({
    status: "local_candidate",
    files: ["value.txt"],
  });
});
