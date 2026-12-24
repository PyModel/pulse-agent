// SPDX-License-Identifier: MIT
// 100% behavioral parity verification between native TypeScript gate-engine.ts
// and vendor/autonomous-pr/scripts/gate.py (all test_gate.py vectors + differential fuzzing).
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  InputError,
  REQUIRED_FLOORS,
  decide,
  health,
  healthAsync,
  policyChain,
  policyChainAsync,
  setup,
  setupAsync,
  validate,
  verifyPr,
} from "../../src/pr/gate-engine.js";

const HEAD = "1".repeat(40);
const OLD = "2".repeat(40);
const GATE_PY = resolve("vendor/autonomous-pr/scripts/gate.py");
const EXAMPLE_JSON = JSON.parse(
  readFileSync("vendor/autonomous-pr/assets/gate-input.example.json", "utf8"),
);

function example(): Record<string, unknown> {
  return structuredClone(EXAMPLE_JSON);
}

function hit(data: Record<string, unknown>, kind: string): Record<string, unknown> {
  const floors = data.floors as Array<{ kind: string; hit: boolean; class: number }>;
  const floor = floors.find((f) => f.kind === kind);
  if (!floor) throw new Error(`no floor ${kind}`);
  floor.hit = true;
  return data;
}

function approve(
  data: Record<string, unknown>,
  human = "owner",
  sha = HEAD,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  (data.approvals as Array<Record<string, unknown>>).push({ human, sha, ...extra });
  return data;
}

describe("Native TS Gate Engine: Decide parity", () => {
  it("refuses alias duplicates filling two seats", () => {
    for (const alias of ["Owner", "@owner", "@OWNER"]) {
      const data = hit(example(), "billing");
      data.humans = ["owner", alias];
      approve(approve(data), alias);
      expect(() => decide(data)).toThrow(InputError);
    }
  });

  it("judges documented example as clean 0_HUMAN", () => {
    const verdict = decide(example());
    expect(verdict.verdict).toBe("0_HUMAN");
    expect(verdict.may_land).toBe(true);
    expect(verdict.blocked_by).toEqual([]);
    expect(verdict.signals_required).toEqual(["tests", "review", "security", "scope"]);
  });

  it("blocks on classifier needs_human until approved at head", () => {
    const data = example();
    (data.classifiers as Record<string, unknown>).decisions = {
      needs_human: true,
      why: "picks a default tip",
    };
    const v1 = decide(data);
    expect(v1.verdict).toBe("1_HUMAN");
    expect(v1.may_land).toBe(false);
    expect(v1.blocked_by).toContain("humans: 0 of 1 seat(s) filled");
    expect(decide(approve(data)).may_land).toBe(true);
  });

  it("handles 2_HUMAN, floor hits, short seats and second_review", () => {
    const d1 = example();
    d1.humans = ["owner", "second"];
    (d1.classifiers as Record<string, unknown>).risk = { needs_human: true, humans: 2 };
    expect(decide(d1).verdict).toBe("2_HUMAN");

    const d2 = approve(hit(example(), "billing"));
    const v2 = decide(d2);
    expect(v2.verdict).toBe("2_HUMAN");
    expect([v2.humans_required, v2.humans_available, v2.seats_short]).toEqual([1, 1, 1]);
    expect(v2.signals_required).toContain("second_review");
    expect(v2.blocked_by).toContain("signal second_review: not_run");
    (d2.signals as Record<string, unknown>).second_review = {
      state: "pass",
      sha: HEAD,
      open_must_fix: 0,
    };
    expect(decide(d2).may_land).toBe(true);
  });

  it("handles tripwire, missing policy, signal states, stale SHA, review must-fix, draft, extra signals", () => {
    const dTrip = example();
    dTrip.tripwire = true;
    expect(decide(dTrip).verdict).toBe("1_HUMAN");

    const dPol = example();
    dPol.policy_files = [];
    expect(decide(dPol).may_land).toBe(false);

    for (const state of ["fail", "pending", "not_run"]) {
      const d = example();
      ((d.signals as Record<string, Record<string, unknown>>).tests ?? {}).state = state;
      expect(decide(d).blocked_by).toContain(`signal tests: ${state}`);
    }

    const dMissing = example();
    Reflect.deleteProperty(dMissing.signals as Record<string, unknown>, "security");
    expect(decide(dMissing).blocked_by).toContain("signal security: not_run");

    const dStale = example();
    ((dStale.signals as Record<string, Record<string, unknown>>).review ?? {}).sha = OLD;
    expect(decide(dStale).blocked_by).toContain(`signal review: stale, ran on ${OLD.slice(0, 12)}`);

    const dMustFix = example();
    ((dMustFix.signals as Record<string, Record<string, unknown>>).review ?? {}).open_must_fix = 2;
    expect(decide(dMustFix).blocked_by).toContain("signal review: 2 must-fix finding(s) open");

    const dDraft = example();
    dDraft.draft = true;
    expect(decide(dDraft).blocked_by).toContain("draft: mark the PR ready first");

    const dExtra = example();
    dExtra.extra_signals = ["e2e"];
    expect(decide(dExtra).blocked_by).toContain("signal e2e: not_run");
  });

  it("handles approval carry rules, break glass, inline reads, and input validation errors", () => {
    const oneHuman = () => {
      const d = example();
      (d.classifiers as Record<string, unknown>).risk = { needs_human: true };
      return d;
    };
    expect(decide(approve(oneHuman(), "claude-reviewer")).humans_counted).toEqual([]);

    const carry = { within_comments: true, adds_scope: false, adds_risk: false };
    expect(
      decide(approve(oneHuman(), "owner", OLD, { class_at_approval: 1, carry })).may_land,
    ).toBe(true);
    expect(
      decide(
        approve(oneHuman(), "owner", OLD, {
          class_at_approval: 1,
          carry: { ...carry, adds_risk: true },
        }),
      ).reapproval_needed,
    ).toEqual(["owner"]);

    // Break glass never waives tests
    const dBg = approve(example());
    (dBg.signals as Record<string, unknown>).security = { state: "pending" };
    (dBg.signals as Record<string, unknown>).tests = { state: "fail" };
    dBg.waivable_signals = ["security", "tests"];
    dBg.break_glass = { active: true, declared_by: "owner", waive: ["security", "tests"] };
    const vBg = decide(dBg);
    expect(vBg.may_land).toBe(false);
    expect(vBg.blocked_by).toContain("break glass cannot waive tests");
    expect(vBg.waived).toEqual(["security"]);

    // Inline reads sorted
    const dInline = example();
    ((dInline.signals as Record<string, Record<string, unknown>>).review ?? {}).source = "inline";
    ((dInline.classifiers as Record<string, Record<string, unknown>>).risk ?? {}).source = "inline";
    expect(decide(dInline).inline_reads).toEqual(["classifier risk", "signal review"]);

    // Required floors
    for (const kind of REQUIRED_FLOORS) {
      const d = example();
      d.floors = (d.floors as Array<{ kind: string }>).filter((f) => f.kind !== kind);
      expect(validate(d)).toContain(`floors: built-in kind ${kind} has no answer`);
    }

    // short_seat_signals must add beyond always required
    const dShort = example();
    dShort.extra_signals = ["lint"];
    dShort.short_seat_signals = ["tests", "lint"];
    expect(validate(dShort)).toContain(
      "short_seat_signals: must name a signal beyond tests, review, security, scope, lint",
    );
  });

  it("verifies PR state identically to gate.py verify_pr", () => {
    const data = approve(hit(example(), "policy"));
    const review = { author: { login: "Owner" }, state: "APPROVED", commit: { oid: HEAD } };
    const ok = verifyPr(data, decide(data), {
      headRefOid: HEAD,
      isDraft: false,
      reviews: [review],
    });
    expect(ok.may_land).toBe(true);
    expect(ok.verified_pr).toBe(true);
    expect(ok.session_approvals).toEqual([]);

    const moved = verifyPr(data, decide(data), {
      headRefOid: OLD,
      isDraft: true,
      reviews: [review],
    });
    expect(moved.may_land).toBe(false);
    expect(moved.blocked_by).toContain(
      `pr head is ${OLD.slice(0, 12)}, the input judged ${HEAD.slice(0, 12)}`,
    );
    expect(moved.blocked_by).toContain("draft: GitHub shows the PR as a draft");

    const overridden = verifyPr(data, decide(data), {
      headRefOid: HEAD,
      isDraft: false,
      reviews: [
        { author: { login: "owner" }, state: "APPROVED", commit: { oid: HEAD } },
        { author: { login: "owner" }, state: "CHANGES_REQUESTED", commit: { oid: HEAD } },
      ],
    });
    expect(overridden.may_land).toBe(false);

    // Session approvals (via: "session") are surfaced in session_approvals for live gate rejection
    const sessionData = approve(hit(example(), "policy"), "owner", HEAD, { via: "session" });
    const sessionChecked = verifyPr(sessionData, decide(sessionData), {
      headRefOid: HEAD,
      isDraft: false,
      reviews: [review],
    });
    expect(sessionChecked.session_approvals).toEqual(["owner"]);

    // Stale review commit SHA does not verify a head-SHA approval
    const staleReview = verifyPr(data, decide(data), {
      headRefOid: HEAD,
      isDraft: false,
      reviews: [{ author: { login: "owner" }, state: "APPROVED", commit: { oid: OLD } }],
    });
    expect(staleReview.may_land).toBe(false);

    // Malformed state / non-array reviews / ghost "@" author fail closed without throwing TypeError
    const badState = verifyPr(data, decide(data), null as unknown as Record<string, unknown>);
    expect(badState.may_land).toBe(false);
    expect(badState.blocked_by.join(" ")).toContain("invalid GitHub PR payload");

    const badReviews = verifyPr(data, decide(data), {
      headRefOid: HEAD,
      isDraft: false,
      reviews: "bad" as unknown as [],
    });
    expect(badReviews.may_land).toBe(false);
    expect(badReviews.blocked_by.join(" ")).toContain("non-list review payload");

    const ghostData = hit(example(), "policy");
    ghostData.humans = ["@"];
    approve(ghostData, "@", HEAD);
    const ghostChecked = verifyPr(ghostData, decide(ghostData), {
      headRefOid: HEAD,
      isDraft: false,
      reviews: [{ author: null, state: "APPROVED", commit: { oid: HEAD } }],
    });
    expect(ghostChecked.may_land).toBe(false);

    // Explicit null list fields, omitted pr -> null, and prototype key in extra_signals
    for (const field of ["humans", "floors", "policy_files", "approvals", "extra_signals"]) {
      const bad = example();
      bad[field] = null;
      expect(() => decide(bad)).toThrow(InputError);
    }
    const noPr = example();
    Reflect.deleteProperty(noPr, "pr");
    expect(decide(noPr).pr).toBeNull();
    const protoSig = example();
    protoSig.extra_signals = ["toString"];
    expect(decide(protoSig).blocked_by).toContain("signal toString: not_run");
  });
});

describe("Native TS Gate Engine: Repo health, setup & policyChain parity", () => {
  let tmp: string;
  let repo: string;
  let day: number;
  const SINCE = "2026-11-01T00:00:00+00:00";
  const UNTIL = "2026-11-30T00:00:00+00:00";
  const POLICY_READY = `# POLICY

## Humans
- owner: sam      <!-- owner -->

## Signals
| Name | Source |
| --- | --- |
| tests | \`bun test\` |
| security | scanner |

## Outcomes
- ledger: policy/outcomes.jsonl
`;

  function git(...args: string[]): string {
    const stamp = `2026-11-${String(day).padStart(2, "0")}T12:00:00+00:00`;
    return execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Gate Test",
        GIT_AUTHOR_EMAIL: "gate-test@example.invalid",
        GIT_COMMITTER_NAME: "Gate Test",
        GIT_COMMITTER_EMAIL: "gate-test@example.invalid",
        GIT_AUTHOR_DATE: stamp,
        GIT_COMMITTER_DATE: stamp,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
      },
    }).trim();
  }

  function commitFile(subject: string, files?: Record<string, string>, body = ""): string {
    day += 1;
    if (files) {
      for (const [p, text] of Object.entries(files)) {
        const target = join(repo, p);
        mkdirSync(join(target, ".."), { recursive: true });
        writeFileSync(target, text, "utf8");
      }
      git("add", "-A");
    } else {
      writeFileSync(join(repo, "file.txt"), `${subject}\n`, { flag: "a" });
      git("add", "file.txt");
    }
    const msg = body ? ["-m", subject, "-m", body] : ["-m", subject];
    git("commit", "-q", ...msg);
    return git("rev-parse", "HEAD");
  }

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "pulse-gate-parity-"));
    repo = join(tmp, "repo");
    mkdirSync(repo);
    day = 1;
    git("init", "-q", "-b", "main");
  });

  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("matches health revert depth, ref isolation, outcomes and rate_breach", async () => {
    commitFile("Add tips (#2)");
    const rev1 = commitFile('Revert "Add tips (#2)" (#3)');
    commitFile('Revert "Revert "Add tips (#2)" (#3)" (#5)');
    const rev3 = commitFile('Revert "Revert "Revert "Add tips (#2)" (#3)" (#5)" (#6)');
    commitFile('Reapply "Add tips (#2)" (#7)');
    const rev5 = commitFile('Revert "Reapply "Add tips (#2)" (#7)" (#8)');

    const report = health({ repo, branch: "main", since: SINCE, until: UNTIL });
    expect(report.reverts).toBe(3);
    expect(report.revert_shas).toEqual([rev5, rev3, rev1]);
    expect(report.tripwire).toBe(true);

    // Unmerged ledger edit on a branch does not clear main tripwire
    git("switch", "-q", "-c", "chore/ledger");
    const rows = [rev1, rev3, rev5]
      .map((sha, i) =>
        JSON.stringify({
          id: `O${i + 1}`,
          kind: "revert",
          status: "closed",
          class_at_merge: 1,
          revert_sha: sha,
        }),
      )
      .join("\n");
    commitFile("Record reverts", { "policy/outcomes.jsonl": `${rows}\n` });

    const onMain = health({
      repo,
      branch: "main",
      ref: "main",
      since: SINCE,
      until: UNTIL,
      outcomes: "policy/outcomes.jsonl",
    });
    expect(onMain.tripwire).toBe(true);

    const onBranch = health({
      repo,
      branch: "main",
      ref: "chore/ledger",
      since: SINCE,
      until: UNTIL,
      outcomes: "policy/outcomes.jsonl",
    });
    expect(onBranch.tripwire).toBe(false);

    // rate_breach, minMerges, open_zero_human_outcomes, and async parity
    const breach = health({
      repo,
      branch: "main",
      ref: "chore/ledger",
      since: SINCE,
      until: UNTIL,
      outcomes: "policy/outcomes.jsonl",
      maxPer1000: 10,
      minMerges: 1,
    });
    expect(breach.rate_breach).toBe(true);
    expect(breach.tripwire).toBe(true);

    // Open 0-human incident trips open_zero_human_outcomes
    commitFile("Open incident", {
      "policy/outcomes.jsonl": `${rows}\n${JSON.stringify({
        id: "O9",
        kind: "incident",
        status: "open",
        class_at_merge: 0,
      })}\n`,
    });
    const openInc = health({
      repo,
      branch: "main",
      ref: "chore/ledger",
      since: SINCE,
      until: UNTIL,
      outcomes: "policy/outcomes.jsonl",
    });
    expect(openInc.open_zero_human_outcomes).toEqual(["O9"]);
    expect(openInc.tripwire).toBe(true);

    const openIncAsync = await healthAsync({
      repo,
      branch: "main",
      ref: "chore/ledger",
      since: SINCE,
      until: UNTIL,
      outcomes: "policy/outcomes.jsonl",
    });
    expect(openIncAsync).toEqual(openInc);
  });

  it("matches setup readiness, setup failures, symlink/prototype containment, and async policyChain parity", async () => {
    // Setup failure cases on repo with no POLICY.md
    commitFile("Initial without policy", { "README.md": "# demo\n" });
    expect(setup(repo, "main", SINCE).ready).toBe(false);

    commitFile("Add policy", {
      "POLICY.md": POLICY_READY,
      "services/billing/POLICY.md": "# Billing\n",
      "policy/outcomes.jsonl": "",
    });
    const setupSync = setup(repo, "main", SINCE);
    expect(setupSync.ready).toBe(true);
    expect(await setupAsync(repo, "main", SINCE)).toEqual(setupSync);

    git("switch", "-q", "-c", "feat/drop");
    git("rm", "-q", "services/billing/POLICY.md");
    day += 1;
    git("commit", "-q", "-m", "Drop billing policy");

    const wt = policyChain(repo, ["services/billing/charge.ts"]);
    expect(wt.paths["services/billing/charge.ts"]).toEqual(["POLICY.md"]);

    const atMain = policyChain(repo, ["services/billing/charge.ts"], "main");
    expect(atMain.paths["services/billing/charge.ts"]).toEqual([
      "services/billing/POLICY.md",
      "POLICY.md",
    ]);
    expect(await policyChainAsync(repo, ["services/billing/charge.ts"], "main")).toEqual(atMain);

    // __proto__ path key does not pollute or crash (stored as own property on null-proto map)
    const protoChain = policyChain(repo, ["__proto__"]);
    expect(Object.getOwnPropertyDescriptor(protoChain.paths, "__proto__")?.value).toEqual([
      "POLICY.md",
    ]);

    // Symlink escaping repo root is rejected
    const outsideDir = mkdtempSync(join(tmpdir(), "pulse-gate-outside-"));
    try {
      symlinkSync(outsideDir, join(repo, "escape-link"));
      expect(() => policyChain(repo, ["escape-link/file.ts"])).toThrow(InputError);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }

    expect(() => policyChain(repo, ["../outside.ts"], "main")).toThrow(InputError);
    expect(() => policyChain(repo, ['"quoted/file.ts"'])).toThrow(InputError);
  });
});

describe("Cross-differential parity: TS gate-engine.ts vs Python gate.py (150 fuzzed vectors)", () => {
  it("produces byte-for-byte identical verdicts and errors across 150 seeded inputs", () => {
    let seed = 424242;
    const rand = (n: number) => {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    };

    const cases: unknown[] = [];
    for (let i = 0; i < 150; i++) {
      const d = example();
      if (rand(4) === 0) d.draft = true;
      if (rand(4) === 0) d.tripwire = true;
      if (rand(5) === 0) d.policy_files = [];
      if (rand(3) === 0) d.humans = ["owner", "second"];
      if (rand(3) === 0) {
        const floorIdx = rand((d.floors as unknown[]).length);
        ((d.floors as Array<Record<string, unknown>>)[floorIdx] ?? {}).hit = true;
      }
      if (rand(3) === 0) {
        (d.classifiers as Record<string, unknown>).risk = {
          needs_human: true,
          humans: rand(2) + 1,
          source: rand(2) === 0 ? "inline" : "fresh",
        };
      }
      if (rand(4) === 0) {
        const states = ["pass", "fail", "pending", "not_run"];
        ((d.signals as Record<string, Record<string, unknown>>).tests ?? {}).state =
          states[rand(4)];
      }
      if (rand(4) === 0) {
        ((d.signals as Record<string, Record<string, unknown>>).review ?? {}).sha =
          rand(2) === 0 ? HEAD : OLD;
        ((d.signals as Record<string, Record<string, unknown>>).review ?? {}).open_must_fix =
          rand(3);
      }
      if (rand(2) === 0) {
        approve(d, "owner", rand(2) === 0 ? HEAD : OLD, {
          class_at_approval: rand(3),
          carry: {
            within_comments: rand(2) === 0,
            adds_scope: rand(2) === 0,
            adds_risk: rand(2) === 0,
          },
        });
      }
      if (rand(5) === 0) {
        d.waivable_signals = ["security", "tests"];
        d.break_glass = {
          active: true,
          declared_by: rand(6) === 0 ? "unlisted" : "owner",
          waive: rand(2) === 0 ? ["security"] : ["tests"],
        };
      }
      // Inject deliberate invalid schemas ~15% of cases, plus explicit null list fields and omitted pr
      if (rand(7) === 0) d.head_sha = "not-a-sha";
      if (rand(8) === 0) d.humans = ["owner", "@OWNER"];
      if (rand(12) === 0) d.humans = null;
      if (rand(12) === 0) d.approvals = null;
      if (rand(10) === 0) Reflect.deleteProperty(d, "pr");
      cases.push(d);
    }

    // Batch-evaluate all 150 vectors in one Python process for speed
    const pyScript = `
import json, runpy, sys
gate = runpy.run_path(sys.argv[1])
cases = json.loads(sys.stdin.read())
out = []
for c in cases:
    try:
        out.append({"ok": True, "verdict": gate["decide"](c)})
    except gate["InputError"] as e:
        out.append({"ok": False, "problems": e.problems})
print(json.dumps(out))
`;
    const pyRun = spawnSync("python3", ["-I", "-B", "-c", pyScript, GATE_PY], {
      input: JSON.stringify(cases),
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(pyRun.status, pyRun.stderr).toBe(0);
    const pyResults = JSON.parse(pyRun.stdout) as Array<
      { ok: true; verdict: unknown } | { ok: false; problems: string[] }
    >;

    for (let i = 0; i < cases.length; i++) {
      const py = pyResults[i];
      let ts: { ok: true; verdict: unknown } | { ok: false; problems: string[] };
      try {
        ts = { ok: true, verdict: decide(cases[i]) };
      } catch (err) {
        if (err instanceof InputError) ts = { ok: false, problems: err.problems };
        else throw err;
      }
      expect(ts, `Mismatch on differential vector #${i}`).toEqual(py);
    }
  });

  it("matches Python gate.py on symlink-plus-parent traversal and null bytes", () => {
    const base = mkdtempSync(join(tmpdir(), "pulse-symlink-parity-"));
    const repo = join(base, "repo");
    const outside = join(base, "outside");
    try {
      mkdirSync(join(repo, "sub", "deep", "leaf"), { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(repo, "POLICY.md"), "# root policy\n");
      writeFileSync(join(repo, "sub", "deep", "POLICY.md"), "# deep policy\n");
      writeFileSync(join(outside, "secret.txt"), "secret\n");
      symlinkSync(outside, join(repo, "escape"));
      symlinkSync(join("sub", "deep", "leaf"), join(repo, "shortcut"));

      // Escape symlink followed by '..' must fail closed identically to Python os.path.realpath
      const pyEscape = spawnSync(
        "python3",
        ["-I", "-B", GATE_PY, "policy-chain", "--root", repo, "escape/../secret.txt"],
        { encoding: "utf8" },
      );
      expect(pyEscape.status).toBe(2);
      expect(() => policyChain(repo, ["escape/../secret.txt"])).toThrow(/outside/);

      // Internal symlink followed by '..' must resolve sub/deep/POLICY.md identically to Python
      const pyShortcut = spawnSync(
        "python3",
        ["-I", "-B", GATE_PY, "policy-chain", "--root", repo, "shortcut/../file.ts"],
        { encoding: "utf8" },
      );
      expect(pyShortcut.status, pyShortcut.stderr).toBe(0);
      const pyChain = JSON.parse(pyShortcut.stdout).paths["shortcut/../file.ts"];
      const tsChain = policyChain(repo, ["shortcut/../file.ts"]).paths["shortcut/../file.ts"];
      expect(tsChain).toEqual(["sub/deep/POLICY.md", "POLICY.md"]);
      expect(tsChain).toEqual(pyChain);

      // Null byte paths fail closed
      expect(() => policyChain(repo, ["a\0b.ts"])).toThrow(/null byte/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
