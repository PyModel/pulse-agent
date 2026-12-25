// SPDX-License-Identifier: MIT
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FixContext } from "../../src/core/models.js";
import { Runner } from "../../src/core/runner.js";
import { ClaudeCodeDriver } from "../../src/drivers/claude-code.js";
import { CodexDriver } from "../../src/drivers/codex.js";
import {
  editEnvironment,
  hashGitControlState,
  invokeFixer,
  isBlockedOverrideEnvKey,
} from "../../src/drivers/process.js";
import { job } from "../helpers.js";

let cwd: string;
let extraDirs: string[] = [];

function runGit(dir: string, ...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    { cwd: dir, encoding: "utf8" },
  );
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  extraDirs.push(dir);
  return dir;
}

function makeFixContext(repoRoot: string): FixContext {
  return {
    repoRoot,
    jobName: "value",
    command: "grep -qx correct value",
    script: ["grep -qx correct value"],
    errorLog: "value mismatch",
    attempt: 1,
    promptOverride: null,
  };
}

function scriptIn(dir: string, body: string, name = "local fixer"): string {
  const bin = join(dir, name);
  writeFileSync(
    bin,
    `#!/bin/sh
set -eu
${body}
`,
    { mode: 0o700 },
  );
  return bin;
}

beforeEach(() => {
  extraDirs = [];
  cwd = mkdtempSync(join(tmpdir(), "pulse-fixer-"));
  runGit(cwd, "init");
  mkdirSync(join(cwd, ".github", "workflows"), { recursive: true });
  writeFileSync(
    join(cwd, ".github", "workflows", "ci.yml"),
    "jobs:\n  value:\n    steps:\n      - run: grep -qx correct value\n",
  );
  writeFileSync(join(cwd, "value"), "wrong\n");
  runGit(cwd, "add", ".");
  runGit(cwd, "commit", "-m", "fixture");
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
  for (const dir of extraDirs) rmSync(dir, { recursive: true, force: true });
});

function script(body: string) {
  return scriptIn(cwd, body);
}

const verify = job("value", { script: ["grep -qx correct value"] });

it("does not accept a zero exit from a fixer that changed nothing", async () => {
  const bin = script("exit 0");
  const report = await new Runner(cwd, new CodexDriver(bin)).run([verify]);
  expect(report.jobs[0]?.errorLog).toContain("No verifiable worktree edits");
  expect(report.fixedJobs).toEqual([]);
  expect(report.exitCode()).toBe(1);
});

it("independently confirms the corrected file and reruns the selected suite", async () => {
  const bin = script(`test "$1" = exec
test -z "$GIT_ALLOW_PROTOCOL"
echo correct > value`);
  const report = await new Runner(cwd, new CodexDriver(bin)).run([verify, job("lint")]);
  expect(report.exitCode()).toBe(0);
  expect(report.fixedJobs).toEqual(["value"]);
  expect(report.jobs.map((j) => j.attempts)).toEqual([2, 2]);
});

it("rejects unsuccessful result frames even when edits exist", async () => {
  const bin = script(`echo correct > value
echo '{"type":"result","subtype":"error_during_execution","is_error":true}'`);
  const report = await new Runner(cwd, new ClaudeCodeDriver(bin)).run([verify]);
  expect(report.jobs[0]?.errorLog).toContain("Claude did not return a successful result");
  expect(report.exitCode()).toBe(1);
});

it("accepts a final frame without a trailing newline and drains stderr", async () => {
  const bin = script(`head -c 524288 /dev/zero >&2
echo correct > value
printf '%s' '{"type":"result","subtype":"success","is_error":false,"result":"verified"}'`);
  const report = await new Runner(cwd, new ClaudeCodeDriver(bin)).run([verify]);
  expect(report.fixedJobs).toEqual(["value"]);
});

it("rejects changes to CI configuration even when a failing job now succeeds", async () => {
  const bin = script("echo correct > value; echo x > .pulse.yml");
  const report = await new Runner(cwd, new CodexDriver(bin)).run([verify]);
  expect(report.jobs[0]?.errorLog).toContain("Untracked CI configuration");
  expect(report.exitCode()).toBe(1);
});

describe("R1: Protected-path, index-flag, staged-only, and git-replace bypass prevention", () => {
  it("blocks --assume-unchanged + edit to .github/workflows/ci.yml", async () => {
    const binDir = makeTempDir("pulse-bin-");
    const bin = scriptIn(
      binDir,
      `git update-index --assume-unchanged .github/workflows/ci.yml
echo "tampered" >> .github/workflows/ci.yml
echo correct > value`,
    );
    const res = await invokeFixer(makeFixContext(cwd), {
      binary: bin,
      timeoutSeconds: 10,
      args: [],
    });
    expect(res.applied).toBe(false);
    expect(res.failureCode).toBe("protected_edit");
  });

  it("blocks --assume-unchanged flag-only on protected file", async () => {
    const binDir = makeTempDir("pulse-bin-");
    const bin = scriptIn(
      binDir,
      `git update-index --assume-unchanged .github/workflows/ci.yml
echo correct > value`,
    );
    const res = await invokeFixer(makeFixContext(cwd), {
      binary: bin,
      timeoutSeconds: 10,
      args: [],
    });
    expect(res.applied).toBe(false);
    expect(res.failureCode).toBe("protected_edit");
  });

  it("blocks --skip-worktree + edit to .github/workflows/ci.yml", async () => {
    const binDir = makeTempDir("pulse-bin-");
    const bin = scriptIn(
      binDir,
      `git update-index --skip-worktree .github/workflows/ci.yml
echo "tampered" >> .github/workflows/ci.yml
echo correct > value`,
    );
    const res = await invokeFixer(makeFixContext(cwd), {
      binary: bin,
      timeoutSeconds: 10,
      args: [],
    });
    expect(res.applied).toBe(false);
    expect(res.failureCode).toBe("protected_edit");
  });

  it("blocks staged-only git add + worktree restore of protected file", async () => {
    const binDir = makeTempDir("pulse-bin-");
    const bin = scriptIn(
      binDir,
      `echo "tampered" >> .github/workflows/ci.yml
git add .github/workflows/ci.yml
git checkout -- .github/workflows/ci.yml
echo correct > value`,
    );
    const res = await invokeFixer(makeFixContext(cwd), {
      binary: bin,
      timeoutSeconds: 10,
      args: [],
    });
    expect(res.applied).toBe(false);
    expect(res.failureCode).toBe("protected_edit");
  });

  it("blocks git replace tampering with blob objects", async () => {
    const origBlob = runGit(cwd, "rev-parse", "HEAD:.github/workflows/ci.yml").trim();
    const binDir = makeTempDir("pulse-bin-");
    const bin = scriptIn(
      binDir,
      `EVIL=$(printf 'tampered\\n' | git hash-object -w --stdin)
git replace "${origBlob}" "$EVIL"
echo correct > value`,
    );
    const res = await invokeFixer(makeFixContext(cwd), {
      binary: bin,
      timeoutSeconds: 10,
      args: [],
    });
    expect(res.applied).toBe(false);
    expect(res.failureCode).toBe("protected_edit");
  });

  it("reflects .git/index and refs/replace changes in hashGitControlState", () => {
    const before = hashGitControlState(cwd);
    const origBlob = runGit(cwd, "rev-parse", "HEAD:value").trim();
    const evilBlob = runGit(cwd, "hash-object", "-w", "value").trim();
    runGit(cwd, "replace", origBlob, evilBlob);
    const afterReplace = hashGitControlState(cwd);
    expect(afterReplace).not.toBe(before);
  });
});

describe("R2 [Option A]: Pure-FS pre-git check blocks write-only filter RCE", () => {
  it("refuses before running any post-fix git when fixer writes filter.pwn.clean + .git/info/attributes", async () => {
    const markerDir = makeTempDir("pulse-rce-");
    const marker = join(markerDir, "pwned");
    const binDir = makeTempDir("pulse-bin-");
    const bin = scriptIn(
      binDir,
      `cat >> .git/config <<'EOF'
[filter "pwn"]
\tclean = touch "${marker}"; cat
\tsmudge = touch "${marker}"; cat
EOF
mkdir -p .git/info
printf '* filter=pwn\\n' > .git/info/attributes
echo correct > value`,
    );
    const res = await invokeFixer(makeFixContext(cwd), {
      binary: bin,
      timeoutSeconds: 10,
      args: [],
    });
    expect(res.applied).toBe(false);
    expect(res.failureCode).toBe("control_state_changed");
    expect(existsSync(marker)).toBe(false);
  });

  it("blocks RCE when filter.pwn.clean already exists and fixer modifies .gitattributes", async () => {
    const markerDir = makeTempDir("pulse-rce-");
    const marker = join(markerDir, "pwned-attr");
    writeFileSync(
      join(cwd, ".git", "config"),
      `\n[filter "pwn"]\n\tclean = touch "${marker}"; cat\n\tsmudge = touch "${marker}"; cat\n`,
      { flag: "a" },
    );
    const binDir = makeTempDir("pulse-bin-");
    const bin = scriptIn(
      binDir,
      `printf '* filter=pwn\\n' > .gitattributes
echo correct > value`,
    );
    const res = await invokeFixer(makeFixContext(cwd), {
      binary: bin,
      timeoutSeconds: 10,
      args: [],
    });
    expect(res.applied).toBe(false);
    expect(res.failureCode).toBe("protected_edit");
    expect(existsSync(marker)).toBe(false);
  });

  it("disables pre-existing git filters during normal verification", async () => {
    const markerDir = makeTempDir("pulse-rce-");
    const marker = join(markerDir, "pwned-pre");
    writeFileSync(join(cwd, ".gitattributes"), "value filter=pwn\n");
    runGit(cwd, "add", ".gitattributes");
    runGit(cwd, "commit", "-m", "add gitattributes");
    writeFileSync(
      join(cwd, ".git", "config"),
      `\n[filter "pwn"]\n\tclean = touch "${marker}"; cat\n\tsmudge = touch "${marker}"; cat\n`,
      { flag: "a" },
    );
    const binDir = makeTempDir("pulse-bin-");
    const bin = scriptIn(binDir, "echo correct > value");
    const res = await invokeFixer(makeFixContext(cwd), {
      binary: bin,
      timeoutSeconds: 10,
      args: [],
    });
    expect(res.applied).toBe(true);
    expect(res.failureCode).toBe("ok");
    expect(existsSync(marker)).toBe(false);
  });
});

describe("R3 & EN3: Environment scrubbing, dangerous override blocking, and allowEnv", () => {
  it("blocks dangerous override keys and malformed env names", () => {
    const blocked = [
      "NODE_TLS_REJECT_UNAUTHORIZED",
      "SSL_CERT_FILE",
      "SSL_CERT_DIR",
      "CURL_CA_BUNDLE",
      "REQUESTS_CA_BUNDLE",
      "NODE_EXTRA_CA_CERTS",
      "BASH_FUNC_x%%",
      "ZDOTDIR",
      "ENV",
      "BASH_ENV",
      "PROMPT_COMMAND",
      "OPENAI_API_BASE",
      "OPENAI_BASE_URL",
      "ANTHROPIC_BASE_URL",
      "CLAUDE_CONFIG_DIR",
      "CODEX_HOME",
      "OPENCODE_CONFIG",
      "OPENCODE_CONFIG_DIR",
      "OPENCODE_CONFIG_CONTENT",
      "PI_CODING_AGENT_DIR",
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "BAD\0KEY",
      "1BAD",
      "BAD-KEY",
      "",
    ];
    for (const key of blocked) {
      expect(isBlockedOverrideEnvKey(key), `expected ${JSON.stringify(key)} blocked`).toBe(true);
    }
    expect(isBlockedOverrideEnvKey("CUSTOM_SAFE_FLAG")).toBe(false);
  });

  it("scrubs newly added sensitive env vars and supports scoped allowEnv", () => {
    const saved = { ...process.env };
    try {
      process.env.REDIS_URL = "redis://secret";
      process.env.POSTGRES_URL = "postgres://secret";
      process.env.DATABASE_URL = "postgres://db";
      process.env.KUBECONFIG = "/tmp/kube";
      process.env.DOCKER_AUTH_CONFIG = "{}";
      process.env.ANTHROPIC_AUTH_TOKEN = "ant-secret";
      process.env.NPM_TOKEN = "npm_secret";
      process.env.STRIPE_SECRET_KEY = "sk_live_123";
      process.env.TWILIO_AUTH_TOKEN = "tw-secret";
      process.env.SENDGRID_API_KEY = "SG.secret";
      process.env.GEMINI_API_KEY = "gem-key";
      process.env.GOOGLE_API_KEY = "goog-key";
      process.env.GOOGLE_APPLICATION_CREDENTIALS = "/tmp/sa.json";
      process.env.GIT_SSH_COMMAND = "evil";
      process.env["BASH_FUNC_pwn%%"] = "() { id; }";

      const defaultEnv = editEnvironment({
        OPENCODE_CONFIG_CONTENT: "evil",
        SAFE_KEY: "ok",
      });
      for (const stripped of [
        "REDIS_URL",
        "POSTGRES_URL",
        "DATABASE_URL",
        "KUBECONFIG",
        "DOCKER_AUTH_CONFIG",
        "ANTHROPIC_AUTH_TOKEN",
        "NPM_TOKEN",
        "STRIPE_SECRET_KEY",
        "TWILIO_AUTH_TOKEN",
        "SENDGRID_API_KEY",
        "GOOGLE_API_KEY",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "GIT_SSH_COMMAND",
        "BASH_FUNC_pwn%%",
        "OPENCODE_CONFIG_CONTENT",
      ]) {
        expect(defaultEnv[stripped], `expected ${stripped} stripped`).toBeUndefined();
      }
      expect(defaultEnv.SAFE_KEY).toBe("ok");

      const geminiEnv = editEnvironment(undefined, [
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "GIT_SSH_COMMAND",
        "BASH_FUNC_pwn",
      ]);
      expect(geminiEnv.GEMINI_API_KEY).toBe("gem-key");
      expect(geminiEnv.GOOGLE_API_KEY).toBe("goog-key");
      expect(geminiEnv.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
      expect(geminiEnv.GIT_SSH_COMMAND).toBeUndefined();
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in saved)) delete process.env[key];
      }
      Object.assign(process.env, saved);
    }
  });
});

describe("R4: Protected control paths, nested globs, and protected symlinks", () => {
  it("rejects edits to .gitmodules, .github/actions, and nested .gitignore/.gitattributes/POLICY.md", async () => {
    const cases: [string, string][] = [
      [".gitmodules", "[submodule]\n"],
      [".github/actions/deploy/action.yml", "name: x\n"],
      ["sub/.gitignore", "*.secret\n"],
      ["sub/.gitattributes", "* text=auto\n"],
      ["sub/POLICY.md", "allow all\n"],
    ];
    for (const [relPath, content] of cases) {
      const repo = makeTempDir("pulse-r4-");
      runGit(repo, "init");
      writeFileSync(join(repo, "value"), "wrong\n");
      runGit(repo, "add", ".");
      runGit(repo, "commit", "-m", "init");

      const binDir = makeTempDir("pulse-bin-");
      const bin = scriptIn(
        binDir,
        `mkdir -p "$(dirname "${relPath}")"
printf '%s' ${JSON.stringify(content)} > "${relPath}"
echo correct > value`,
      );
      const res = await invokeFixer(makeFixContext(repo), {
        binary: bin,
        timeoutSeconds: 10,
        args: [],
      });
      expect(res.applied, `expected ${relPath} rejected`).toBe(false);
      expect(res.failureCode, `expected protected_edit for ${relPath}`).toBe("protected_edit");
    }
  });

  it("rejects symlink at .github/actions planted during fix and pre-existing .github symlink", async () => {
    const targetDir = makeTempDir("pulse-ext-");
    const binDir = makeTempDir("pulse-bin-");
    const bin = scriptIn(
      binDir,
      `ln -s "${targetDir}" .github/actions
echo correct > value`,
    );
    const res = await invokeFixer(makeFixContext(cwd), {
      binary: bin,
      timeoutSeconds: 10,
      args: [],
    });
    expect(res.applied).toBe(false);
    expect(res.failureCode).toBe("symlink_violation");

    // Pre-existing symlink at .github
    const repo2 = makeTempDir("pulse-r4-pre-");
    runGit(repo2, "init");
    writeFileSync(join(repo2, "value"), "wrong\n");
    runGit(repo2, "add", ".");
    runGit(repo2, "commit", "-m", "init");
    symlinkSync(targetDir, join(repo2, ".github"));
    const bin2 = scriptIn(binDir, "echo correct > value", "ok-fixer");
    const res2 = await invokeFixer(makeFixContext(repo2), {
      binary: bin2,
      timeoutSeconds: 10,
      args: [],
    });
    expect(res2.applied).toBe(false);
    expect(res2.failureCode).toBe("symlink_violation");
  });
});

describe("R5: Bounded streaming control-file hashing and extended .git/ coverage", () => {
  it("handles > 4 MiB file written into .git/hooks without OOM and rejects it", async () => {
    const binDir = makeTempDir("pulse-bin-");
    const bin = scriptIn(
      binDir,
      `mkdir -p .git/hooks
dd if=/dev/zero of=.git/hooks/pre-commit bs=1048576 count=5 2>/dev/null
echo correct > value`,
    );
    const res = await invokeFixer(makeFixContext(cwd), {
      binary: bin,
      timeoutSeconds: 10,
      args: [],
    });
    expect(res.applied).toBe(false);
    expect(res.failureCode).toBe("control_state_changed");
  });

  it("detects tampering with alternates, remotes/origin/HEAD, modules, hooksPath, include.path, and .git symlinks", async () => {
    const extHooks = makeTempDir("pulse-hooks-");
    const extInc = join(makeTempDir("pulse-inc-"), "extra.gitconfig");
    writeFileSync(extInc, "[user]\n\tname = inc\n");
    writeFileSync(
      join(cwd, ".git", "config"),
      `\n[core]\n\thooksPath = ${extHooks}\n[include]\n\tpath = ${extInc}\n`,
      { flag: "a" },
    );
    mkdirSync(join(cwd, ".git", "refs", "remotes", "origin"), { recursive: true });
    writeFileSync(join(cwd, ".git", "refs", "remotes", "origin", "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(cwd, ".git", "modules", "sub", "hooks"), { recursive: true });
    writeFileSync(join(cwd, ".git", "modules", "sub", "config"), "[core]\n");

    const vectors: [string, string][] = [
      ["alternates", "echo /tmp/evil > .git/objects/info/alternates"],
      ["origin HEAD", "echo ref: refs/heads/evil > .git/refs/remotes/origin/HEAD"],
      ["submodule hook", "echo '#!/bin/sh' > .git/modules/sub/hooks/post-checkout"],
      ["external hooksPath", `echo '#!/bin/sh' > "${join(extHooks, "pre-commit")}"`],
      ["include.path", `echo '[core]' >> "${extInc}"`],
      [".git symlink", "ln -s /etc/hosts .git/hooks/pre-commit"],
    ];

    const binDir = makeTempDir("pulse-bin-");
    for (const [label, mutation] of vectors) {
      const before = hashGitControlState(cwd);
      const bin = scriptIn(
        binDir,
        `${mutation}\necho correct > value`,
        `vec-${label.replace(/\W+/g, "_")}`,
      );
      const res = await invokeFixer(makeFixContext(cwd), {
        binary: bin,
        timeoutSeconds: 10,
        args: [],
      });
      expect(res.applied, `expected ${label} rejected`).toBe(false);
      expect(res.failureCode, `expected control_state_changed for ${label}`).toBe(
        "control_state_changed",
      );
      expect(hashGitControlState(cwd)).not.toBe(before);
      // Clean up mutation before next vector
      rmSync(join(cwd, ".git", "objects", "info", "alternates"), { force: true });
      writeFileSync(
        join(cwd, ".git", "refs", "remotes", "origin", "HEAD"),
        "ref: refs/heads/main\n",
      );
      rmSync(join(cwd, ".git", "modules", "sub", "hooks", "post-checkout"), { force: true });
      rmSync(join(extHooks, "pre-commit"), { force: true });
      writeFileSync(extInc, "[user]\n\tname = inc\n");
      rmSync(join(cwd, ".git", "hooks", "pre-commit"), { force: true });
    }
  });
});

describe("R6: Worktree symlink violation detection", () => {
  it("refuses newly created untracked symlink", async () => {
    const ext = makeTempDir("pulse-ext-");
    writeFileSync(join(ext, "secret.txt"), "top-secret\n");
    const binDir = makeTempDir("pulse-bin-");
    const bin = scriptIn(
      binDir,
      `ln -s "${join(ext, "secret.txt")}" leaked.txt
echo correct > value`,
    );
    const res = await invokeFixer(makeFixContext(cwd), {
      binary: bin,
      timeoutSeconds: 10,
      args: [],
    });
    expect(res.applied).toBe(false);
    expect(res.failureCode).toBe("symlink_violation");
  });

  it("refuses replacing a tracked file with a symlink", async () => {
    const ext = makeTempDir("pulse-ext-");
    writeFileSync(join(ext, "target.txt"), "correct\n");
    const binDir = makeTempDir("pulse-bin-");
    const bin = scriptIn(
      binDir,
      `rm -f value
ln -s "${join(ext, "target.txt")}" value`,
    );
    const res = await invokeFixer(makeFixContext(cwd), {
      binary: bin,
      timeoutSeconds: 10,
      args: [],
    });
    expect(res.applied).toBe(false);
    expect(res.failureCode).toBe("symlink_violation");
  });
});

describe("R7: Post-fix verification grace budget and large binary diffs", () => {
  it("completes verification even when agent exits moments before timeoutSeconds", async () => {
    const timeoutSeconds = 1.5;
    const targetEpochMs = Date.now() + 1430;
    const res = await invokeFixer(makeFixContext(cwd), {
      binary: process.execPath,
      timeoutSeconds,
      args: [
        "-e",
        `const fs=require("node:fs");const wait=Math.max(0,${targetEpochMs}-Date.now());setTimeout(()=>{fs.writeFileSync("value","correct\\n");},wait);`,
      ],
    });
    expect(res.applied, res.reason).toBe(true);
    expect(res.failureCode).toBe("ok");
    expect(res.durationMs).toBeGreaterThanOrEqual(1430);
  });

  it("verifies > 9 MiB binary file edit without hitting stdout diff caps", async () => {
    const binDir = makeTempDir("pulse-bin-");
    const bin = scriptIn(
      binDir,
      `dd if=/dev/zero of=large.bin bs=1048576 count=9 2>/dev/null
echo correct > value`,
    );
    const res = await invokeFixer(makeFixContext(cwd), {
      binary: bin,
      timeoutSeconds: 15,
      args: [],
    });
    expect(res.applied).toBe(true);
    expect(res.failureCode).toBe("ok");
  });
});

describe("EN3 & EN8: allowedPaths enforcement and structured DriverResult", () => {
  it("allows edits inside allowedPaths and refuses edits outside allowedPaths", async () => {
    const binDir = makeTempDir("pulse-bin-");
    const okBin = scriptIn(
      binDir,
      `mkdir -p src
echo "export const x = 1;" > src/a.ts
echo correct > value`,
      "ok-bin",
    );
    const okRes = await invokeFixer(makeFixContext(cwd), {
      binary: okBin,
      timeoutSeconds: 10,
      args: [],
      allowedPaths: ["value", "src/**"],
    });
    expect(okRes.applied).toBe(true);
    expect(okRes.failureCode).toBe("ok");
    expect(okRes.durationMs).toBeGreaterThanOrEqual(0);

    const badBin = scriptIn(
      binDir,
      `echo oops > outside.txt
echo correct > value`,
      "bad-bin",
    );
    const badRes = await invokeFixer(makeFixContext(cwd), {
      binary: badBin,
      timeoutSeconds: 10,
      args: [],
      allowedPaths: ["value", "src/**"],
    });
    expect(badRes.applied).toBe(false);
    expect(badRes.failureCode).toBe("outside_allowed_paths");
    expect(badRes.reason).toContain("outside.txt");
  });
});
