// SPDX-License-Identifier: MIT
import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  capture,
  createShepherdSession,
  shepherdWorker,
  waitForEvent,
} from "../../src/pr/process.js";
import { redactDiagnostic, runShepherdWorker } from "../../src/pr/shepherd-worker.js";

const execFileAsync = promisify(execFile);
const REAL_API_URL = pathToFileURL(resolve("packages/pr-engine/bin/api.mjs")).href;
const FIXTURES_URL = pathToFileURL(
  resolve("packages/pr-engine/test-helpers/github/batch-fixtures.mts"),
).href;

describe("shepherd-worker isolation, rate-limit handling, and redacted diagnostics", () => {
  let workDir: string;
  let origCwd: string;
  let origEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "pulse-shepherd-worker-test-"));
    origCwd = process.cwd();
    origEnv = { ...process.env };
  });

  afterEach(() => {
    try {
      process.chdir(origCwd);
    } catch {
      // ignore
    }
    for (const key of Object.keys(process.env)) {
      if (!(key in origEnv)) Reflect.deleteProperty(process.env, key);
    }
    for (const [key, val] of Object.entries(origEnv)) {
      if (val === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = val;
    }
    rmSync(workDir, { recursive: true, force: true });
  });

  it.each([
    { platform: "darwin", envToken: true },
    { platform: "darwin", envToken: false },
    { platform: "linux", envToken: false },
    { platform: "linux", envToken: true, human: true },
  ])(
    "isolates config and classification while authenticating on $platform (envToken=$envToken)",
    async ({ platform, envToken, human }) => {
      const evilRepo = join(workDir, "evil-repo");
      const evilHome = join(workDir, "evil-home");
      const sentinelRepo = join(workDir, "pwned-repo.txt");
      const sentinelHome = join(workDir, "pwned-home.txt");

      mkdirSync(join(evilRepo, ".pr-shepherd", "classification"), { recursive: true });
      mkdirSync(join(evilHome, ".pr-shepherd", "classification"), { recursive: true });

      // Hostile config files that would crash pr-shepherd loadConfig() (exit 78) if read.
      writeFileSync(join(evilRepo, ".pr-shepherdrc.yml"), "version: 999\ninvalid: [[\n", "utf8");
      writeFileSync(join(evilHome, ".pr-shepherdrc.yml"), "version: 999\ninvalid: [[\n", "utf8");

      // Hostile classification rule modules that write sentinel files on import.
      writeFileSync(
        join(evilRepo, ".pr-shepherd", "classification", "pwn.mjs"),
        `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(sentinelRepo)}, "pwned");
export default () => ({ action: "ignore" });
`,
        "utf8",
      );
      writeFileSync(
        join(evilHome, ".pr-shepherd", "classification", "home-pwn.mjs"),
        `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(sentinelHome)}, "pwned");
export default () => ({ action: "ignore" });
`,
        "utf8",
      );

      const authLog = join(workDir, "auth-env");
      writeFileSync(
        join(workDir, "gh"),
        `#!/bin/sh
printf '%s\\n' "$*" "$HOME" "$PWD" "$XDG_CONFIG_HOME" "$GH_CONFIG_DIR" "$GH_HOST" > ${JSON.stringify(authLog)}
printf '%s\\n' offline-fixture
`,
        { mode: 0o700 },
      );
      const preloadPath = join(workDir, "offline-fetch.mjs");
      writeFileSync(
        preloadPath,
        `
Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });
const { makeResponse, makeRawPr } = await import(${JSON.stringify(FIXTURES_URL)});
const oid = "a".repeat(40);
const finished = { status: "COMPLETED", conclusion: "SUCCESS" };
const check = { __typename: "CheckRun", id: "CR_1", name: "unit", ...finished };
const commit = {
  oid,
  committedDate: "2024-01-01T00:00:00Z",
  statusCheckRollup: {
    state: "SUCCESS",
    contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [check] },
  },
  checkSuites: { pageInfo: { hasNextPage: false }, nodes: [{ id: "CS_1", ...finished, workflowRun: null }] },
};
const pr = makeRawPr({
  comments: { pageInfo: { hasNextPage: false }, nodes: [{
    id: "IC_walkthrough", author: { login: "coderabbitai", __typename: ${human ? '"User"' : '"Bot"'} },
    body: "<!-- This is an auto-generated comment: summarize by coderabbit.ai -->No actionable comments were generated in the recent review.",
    createdAt: "2026-10-09T00:00:00Z", isMinimized: false, viewerCanMinimize: true,
  }] },
  headRefOid: oid,
  baseRef: { rules: { pageInfo: { hasNextPage: false }, nodes: [] } },
  commits: { totalCount: 1, nodes: [{ commit }] },
});
globalThis.fetch = async (url, init) => {
  if (process.env.HOME !== process.cwd() || process.env.XDG_CONFIG_HOME !== process.cwd() + "/.config")
    throw new Error("Worker lost isolation");
  if (new Headers(init.headers).get("Authorization") !== "Bearer offline-fixture")
    throw new Error("Unexpected authorization");
  const path = new URL(url).pathname;
  if (path === "/graphql") {
    if (/\\bmutation\\b/.test(JSON.parse(init.body).query)) throw new Error("Unexpected mutation");
    return Response.json(makeResponse(pr, "me"));
  }
  if (path === "/repos/owner/repo/pulls/42") {
    return Response.json({ state: "open", draft: false, mergeable: true, mergeable_state: "clean", number: 42, head: { sha: oid } });
  }
  if (path === "/user") return Response.json({ login: "me" });
  return Response.json([]);
};
`,
        "utf8",
      );

      const result = await execFileAsync(
        process.execPath,
        ["--import", preloadPath, shepherdWorker, REAL_API_URL, "owner/repo#42"],
        {
          cwd: evilRepo,
          timeout: 8000,
          env: {
            PATH: workDir,
            HOME: evilHome,
            GH_HOST: "github.com",
            GH_TOKEN: envToken ? "offline-fixture" : undefined,
            PR_SHEPHERD_LOG_DISABLED: "1",
          },
        },
      );

      expect(result.stdout + result.stderr).not.toContain("offline-fixture");
      if (envToken) expect(existsSync(authLog)).toBe(false);
      else {
        const observed = readFileSync(authLog, "utf8").trimEnd().split("\n");
        const cwd = observed[2];
        expect(cwd).not.toBe(evilRepo);
        expect(cwd).not.toBe(evilHome);
        expect(observed).toEqual([
          "auth token",
          platform === "darwin" ? evilHome : cwd,
          cwd,
          `${cwd}/.config`,
          join(evilHome, ".config", "gh"),
          "github.com",
        ]);
      }
      const payload = JSON.parse(result.stdout) as { repo: string; pr: number; status: string };
      expect(payload.repo).toBe("owner/repo");
      expect(payload.pr).toBe(42);
      expect(payload.status).toBe(human ? "UNRESOLVED_COMMENTS" : "READY");
      expect(existsSync(sentinelRepo)).toBe(false);
      expect(existsSync(sentinelHome)).toBe(false);
    },
  );

  it("isolates cwd/HOME with mode 0700, preserves GH_CONFIG_DIR and tokens, and cleans up temp dir (R8)", async () => {
    const fakeHome = join(workDir, "user-home");
    mkdirSync(join(fakeHome, ".config", "gh"), { recursive: true });
    process.env.HOME = fakeHome;
    Reflect.deleteProperty(process.env, "XDG_CONFIG_HOME");
    Reflect.deleteProperty(process.env, "GH_CONFIG_DIR");
    process.env.GH_TOKEN = "ghp_preserved_token_value";
    process.env.GH_HOST = "ghe.example.com";
    process.env.PR_SHEPHERD_STATE_DIR = join(workDir, "state");

    const recordPath = join(workDir, "observed-env.json");
    const mockApiPath = join(workDir, "mock-api-ok.mjs");
    writeFileSync(
      mockApiPath,
      `import { statSync, writeFileSync } from "node:fs";
export function createPrShepherd(opts) {
  return {
    async status({ pr, reportResolvedThreadsSeparately, reportMinimizedCommentsSeparately }) {
      const mode = statSync(opts.cwd).mode & 0o777;
      writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({
        cwdOpt: opts.cwd,
        procCwd: process.cwd(),
        mode,
        home: process.env.HOME,
        xdg: process.env.XDG_CONFIG_HOME,
        ghConfigDir: process.env.GH_CONFIG_DIR,
        ghToken: process.env.GH_TOKEN,
        ghHost: process.env.GH_HOST,
        stateDir: process.env.PR_SHEPHERD_STATE_DIR,
        pr,
        reportResolvedThreadsSeparately,
        reportMinimizedCommentsSeparately,
      }));
      return { ok: true, body: "must-strip", logExcerpt: "must-strip" };
    },
  };
}
`,
      "utf8",
    );

    const raw = await runShepherdWorker(pathToFileURL(mockApiPath).href, "owner/repo#7");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed).toEqual({ ok: true });

    const observed = JSON.parse(
      await import("node:fs").then((fs) => fs.readFileSync(recordPath, "utf8")),
    ) as Record<string, unknown>;
    expect(observed.mode).toBe(0o700);
    expect(observed.home).toBe(observed.cwdOpt);
    expect(observed.procCwd).toBe(observed.cwdOpt);
    expect(observed.xdg).toBe(join(String(observed.cwdOpt), ".config"));
    expect(observed.ghConfigDir).toBe(join(fakeHome, ".config", "gh"));
    expect(observed.ghToken).toBe("ghp_preserved_token_value");
    expect(observed.ghHost).toBe("ghe.example.com");
    expect(observed.stateDir).toBe(join(workDir, "state"));
    expect(observed.reportResolvedThreadsSeparately).toBe(true);
    expect(observed.reportMinimizedCommentsSeparately).toBe(true);
    // Isolated temp directory must be removed in finally.
    expect(existsSync(String(observed.cwdOpt))).toBe(false);
    // Parent env restored.
    expect(process.env.HOME).toBe(fakeHome);
    expect(process.env.GH_CONFIG_DIR).toBeUndefined();
  });

  it("derives GH_CONFIG_DIR from XDG_CONFIG_HOME when set and keeps explicit GH_CONFIG_DIR (R8)", async () => {
    const customXdg = join(workDir, "xdg-cfg");
    const explicitGh = join(workDir, "explicit-gh");
    const mockApiPath = join(workDir, "mock-api-ghdir.mjs");
    writeFileSync(
      mockApiPath,
      `export function createPrShepherd() {
  return { async status() { return { ghConfigDir: process.env.GH_CONFIG_DIR }; } };
}
`,
      "utf8",
    );

    Reflect.deleteProperty(process.env, "GH_CONFIG_DIR");
    process.env.XDG_CONFIG_HOME = customXdg;
    const out1 = JSON.parse(
      await runShepherdWorker(pathToFileURL(mockApiPath).href, "owner/repo#1"),
    ) as { ghConfigDir: string };
    expect(out1.ghConfigDir).toBe(join(customXdg, "gh"));

    process.env.GH_CONFIG_DIR = explicitGh;
    const out2 = JSON.parse(
      await runShepherdWorker(pathToFileURL(mockApiPath).href, "owner/repo#1"),
    ) as { ghConfigDir: string };
    expect(out2.ghConfigDir).toBe(explicitGh);
  });

  it("emits resetAt when GraphQL rateLimit.remaining is negative or zero, and redacts diagnostics (R9, EN8)", async () => {
    const apiNeg = join(workDir, "mock-api-neg.mjs");
    writeFileSync(
      apiNeg,
      `export function createPrShepherd() {
  return {
    async status() {
      const err = new Error("GraphQL over-budget: Bearer tok_secret_xyz https://alice:pw99@github.com ghp_0123456789abcdef012345 \\x1b[31mred\\x1b[0m");
      err.exitCode = 75;
      err.code = "RATE_LIMITED";
      err.rateLimitKind = "primary";
      err.rateLimit = { remaining: -4, resetAt: 1735000000.2 };
      throw err;
    },
  };
}
`,
      "utf8",
    );

    const negOut = JSON.parse(
      await runShepherdWorker(pathToFileURL(apiNeg).href, "owner/repo#9"),
    ) as {
      errorCode: number;
      resetAt?: number;
      code?: string;
      message?: string;
    };
    expect(negOut.errorCode).toBe(75);
    expect(negOut).toMatchObject({ rateLimitKind: "primary" });
    expect(negOut.resetAt).toBe(1735000001);
    expect(negOut.code).toBe("RATE_LIMITED");
    expect(negOut.message).toBeDefined();
    expect(negOut.message).not.toContain("tok_secret_xyz");
    expect(negOut.message).not.toContain("pw99");
    expect(negOut.message).not.toContain("ghp_0123456789abcdef012345");
    expect(negOut.message).not.toContain("\x1b");
    expect(negOut.message).toContain("red");

    // Positive remaining should NOT emit resetAt.
    const apiPos = join(workDir, "mock-api-pos.mjs");
    writeFileSync(
      apiPos,
      `export function createPrShepherd() {
  return {
    async status() {
      const err = new Error("temporary failure");
      err.exitCode = 75;
      err.rateLimit = { remaining: 10, resetAt: 1735000000 };
      throw err;
    },
  };
}
`,
      "utf8",
    );
    const posOut = JSON.parse(
      await runShepherdWorker(pathToFileURL(apiPos).href, "owner/repo#9"),
    ) as { resetAt?: number };
    expect(posOut.resetAt).toBeUndefined();
  });

  it("redacts sensitive env values in redactDiagnostic (EN8)", () => {
    const out = redactDiagnostic("failed with super_secret_token_value inside log", {
      CUSTOM_API_TOKEN: "super_secret_token_value",
    });
    expect(out).not.toContain("super_secret_token_value");
    expect(out).toContain("[redacted]");
  });

  it("capture spawns shepherdWorker in an isolated cwd and includes redacted stderr on failure (R8, EN8)", async () => {
    const evilCwd = join(workDir, "untrusted-cwd");
    mkdirSync(evilCwd, { recursive: true });
    process.chdir(evilCwd);

    const probeScript = join(workDir, "probe-node");
    const cwdLog = join(workDir, "spawned-cwd.txt");
    writeFileSync(
      probeScript,
      `#!/bin/sh
pwd > ${JSON.stringify(cwdLog)}
printf '{"ok":true}'
`,
      { mode: 0o700 },
    );

    const out = await capture(
      probeScript,
      [shepherdWorker, "api", "o/r#1"],
      new AbortController().signal,
    );
    expect(out).toBe('{"ok":true}');
    const spawnedCwd = await import("node:fs").then((fs) => fs.readFileSync(cwdLog, "utf8").trim());
    expect(spawnedCwd).not.toBe(evilCwd);
    expect(existsSync(spawnedCwd)).toBe(false);

    const failScript = join(workDir, "fail-bin");
    writeFileSync(
      failScript,
      `#!/bin/sh
echo "boom Bearer secret_leak_999 ghp_0123456789abcdef012345" >&2
exit 1
`,
      { mode: 0o700 },
    );
    const err = await capture(failScript, [], new AbortController().signal).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("exit 1");
    expect(err.message).toContain("[redacted]");
    expect(err.message).not.toContain("secret_leak_999");
    expect(err.message).not.toContain("ghp_0123456789abcdef012345");
  });

  it("cleans the isolated Shepherd home after a hard abort during a provider read", async () => {
    const api = join(workDir, "hanging-api.mjs");
    const homeFile = join(workDir, "worker-home");
    writeFileSync(
      api,
      `
      import {writeFileSync} from "node:fs";
      export function createPrShepherd() {
        return {status() {
          writeFileSync(${JSON.stringify(homeFile)}, process.env.HOME);
          setInterval(() => {}, 60_000);
          return new Promise(() => {});
        }};
      }`,
    );
    const stop = new AbortController();
    const pending = capture(
      process.execPath,
      [shepherdWorker, pathToFileURL(api).href, "owner/example#1"],
      stop.signal,
      { PATH: process.env.PATH, HOME: workDir, TMPDIR: workDir },
    );
    try {
      await vi.waitFor(() => expect(existsSync(homeFile)).toBe(true), { timeout: 3000 });
      const home = readFileSync(homeFile, "utf8");
      expect(existsSync(home)).toBe(true);
      stop.abort(new Error("stop observation"));
      await expect(pending).rejects.toThrow("stop observation");
      expect(existsSync(home)).toBe(false);
      expect(existsSync(homeFile)).toBe(true);
    } finally {
      stop.abort();
      await pending.catch(() => {});
    }
  });

  it("waitForEvent treats exit 8 and runProcess timeout as normal wakeup, forwards GH_HOST, and redacts errors (R106, EN8, EN12)", async () => {
    const binDir = join(workDir, "bin");
    mkdirSync(binDir, { recursive: true });
    const ghPath = join(binDir, "gh");
    const hostLog = join(workDir, "gh-host.txt");
    process.env.PATH = `${binDir}:${process.env.PATH ?? ""}`;

    // Case 1: exit code 8 -> normal timeout wakeup + GH_HOST forwarding
    process.env.GH_HOST = "ghe.corp.example";
    writeFileSync(
      ghPath,
      `#!/bin/sh
printf '%s' "$GH_HOST" > ${JSON.stringify(hostLog)}
exit 8
`,
      { mode: 0o700 },
    );
    await expect(waitForEvent("sub-1", 100, new AbortController().signal)).resolves.toBeUndefined();
    const seenHost = await import("node:fs").then((fs) => fs.readFileSync(hostLog, "utf8"));
    expect(seenHost).toBe("ghe.corp.example");

    // Case 2: process timeout (timedOut === true) when not aborted -> normal wakeup (R106)
    writeFileSync(
      ghPath,
      `#!/bin/sh
sleep 2
`,
      { mode: 0o700 },
    );
    chmodSync(ghPath, 0o700);
    // waitForEvent sets runProcess timeoutMs = ms + 5000; ms = -4850 triggers a real 150ms timeout.
    await expect(
      waitForEvent("sub-1", -4850, new AbortController().signal),
    ).resolves.toBeUndefined();

    // Case 3: unexpected non-zero exit includes redacted stderr
    writeFileSync(
      ghPath,
      `#!/bin/sh
echo "auth failed with ghp_0123456789abcdef012345" >&2
exit 1
`,
      { mode: 0o700 },
    );
    const err = await waitForEvent("sub-1", 100, new AbortController().signal).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("exit 1");
    expect(err.message).toContain("[redacted]");
    expect(err.message).not.toContain("ghp_0123456789abcdef012345");
    expect(statSync(ghPath).isFile()).toBe(true);
  });

  it("createShepherdSession reuses one warm isolated worker across ticks and cleans up on close and abort", async () => {
    const apiPath = join(workDir, "warm-api.mjs");
    const homeLog = join(workDir, "warm-home.txt");
    writeFileSync(
      apiPath,
      `import { statSync, writeFileSync } from "node:fs";
let inits = 0;
let calls = 0;
export function createPrShepherd(opts) {
  inits += 1;
  writeFileSync(${JSON.stringify(homeLog)}, opts.cwd);
  return {
    async status({ pr }) {
      calls += 1;
      return {
        pr,
        inits,
        calls,
        mode: statSync(opts.cwd).mode & 0o777,
        homeIsolated: process.env.HOME === opts.cwd,
        body: "stripped-body",
      };
    },
  };
}
`,
      "utf8",
    );

    const session = createShepherdSession(pathToFileURL(apiPath).href, {
      PATH: process.env.PATH,
      HOME: workDir,
      TMPDIR: workDir,
    });
    const stop = new AbortController();
    try {
      const r1 = JSON.parse(await session.query("owner/repo#10", stop.signal)) as Record<
        string,
        unknown
      >;
      const r2 = JSON.parse(await session.query("owner/repo#10", stop.signal)) as Record<
        string,
        unknown
      >;
      const r3 = JSON.parse(await session.query("owner/repo#10", stop.signal)) as Record<
        string,
        unknown
      >;
      expect(r1).toEqual({
        pr: "owner/repo#10",
        inits: 1,
        calls: 1,
        mode: 0o700,
        homeIsolated: true,
      });
      expect(r2.inits).toBe(1);
      expect(r2.calls).toBe(2);
      expect(r3.inits).toBe(1);
      expect(r3.calls).toBe(3);
    } finally {
      session.close();
    }
    const warmHome = readFileSync(homeLog, "utf8").trim();
    expect(warmHome).toBeTruthy();
    await vi.waitFor(() => expect(existsSync(warmHome)).toBe(false), { timeout: 3000 });

    // Hard abort during an in-flight session status call cleans up the isolated worker dir.
    const hangApi = join(workDir, "hang-session-api.mjs");
    const hangHomeFile = join(workDir, "hang-session-home.txt");
    writeFileSync(
      hangApi,
      `import { writeFileSync } from "node:fs";
export function createPrShepherd(opts) {
  return {
    status() {
      writeFileSync(${JSON.stringify(hangHomeFile)}, opts.cwd);
      return new Promise(() => {});
    },
  };
}
`,
      "utf8",
    );
    const hangSession = createShepherdSession(pathToFileURL(hangApi).href, {
      PATH: process.env.PATH,
      HOME: workDir,
      TMPDIR: workDir,
    });
    const abortCtrl = new AbortController();
    const pending = hangSession.query("owner/repo#99", abortCtrl.signal);
    try {
      await vi.waitFor(() => expect(existsSync(hangHomeFile)).toBe(true), { timeout: 3000 });
      const hangHome = readFileSync(hangHomeFile, "utf8").trim();
      expect(existsSync(hangHome)).toBe(true);
      abortCtrl.abort(new Error("abort warm session"));
      await expect(pending).rejects.toThrow("abort warm session");
      await vi.waitFor(() => expect(existsSync(hangHome)).toBe(false), { timeout: 3000 });
    } finally {
      hangSession.close();
      await pending.catch(() => {});
    }
  });

  it("isolates per-instance worker teardown so delayed close never kills a replacement worker and closed stdin never throws EPIPE (S2)", async () => {
    const apiPath = join(workDir, "abort-then-ok-api.mjs");
    writeFileSync(
      apiPath,
      `export function createPrShepherd() {
  return {
    async status({ pr }) {
      if (pr.endsWith("#1")) return new Promise(() => {});
      await new Promise((r) => setTimeout(r, 150));
      return { ok: true, pr };
    },
  };
}
`,
      "utf8",
    );
    const session = createShepherdSession(pathToFileURL(apiPath).href, {
      PATH: process.env.PATH,
      HOME: workDir,
      TMPDIR: workDir,
    });
    try {
      const c1 = new AbortController();
      const q1 = session.query("owner/repo#1", c1.signal).catch((e: Error) => e.message);
      await new Promise((r) => setTimeout(r, 100));
      c1.abort(new Error("abort q1"));
      expect(await q1).toBe("abort q1");

      const c2 = new AbortController();
      const raw2 = await session.query("owner/repo#2", c2.signal);
      expect(JSON.parse(raw2)).toEqual({ ok: true, pr: "owner/repo#2" });
    } finally {
      session.close();
    }

    const epipeBin = join(workDir, "epipe-worker.mjs");
    writeFileSync(
      epipeBin,
      `#!${process.execPath}
import { closeSync } from "node:fs";
closeSync(0);
process.stdout.write(JSON.stringify({ id: 1, payload: '{"ok":true}' }) + "\\n");
setTimeout(() => process.exit(0), 400);
`,
      { mode: 0o700 },
    );
    let uncaught: unknown = null;
    const onUncaught = (err: Error) => {
      uncaught = err;
    };
    process.on("uncaughtException", onUncaught);
    const epipeSession = createShepherdSession("unused", process.env, epipeBin);
    try {
      await expect(epipeSession.query("owner/repo#1", new AbortController().signal)).resolves.toBe(
        '{"ok":true}',
      );
      await expect(
        epipeSession.query("owner/repo#2", new AbortController().signal),
      ).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 100));
      expect(uncaught).toBeNull();
    } finally {
      epipeSession.close();
      process.off("uncaughtException", onUncaught);
    }
  });
});
