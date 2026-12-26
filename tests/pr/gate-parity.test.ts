// SPDX-License-Identifier: MIT
// Compare Pulse gate decisions with the independent Python reference and generated vectors.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  InputError,
  REQUIRED_FLOORS,
  decide,
  health,
  healthAsync,
  landedChanges,
  landedChangesAsync,
  policyChain,
  policyChainAsync,
  readOutcomes,
  roundHalfToEven1,
  setup,
  setupAsync,
  validate,
  verifyPr,
} from "../../src/pr/gate-engine.js";

const HEAD = "1".repeat(40);
const OLD = "2".repeat(40);
const EXAMPLE_JSON = JSON.parse(readFileSync("examples/gate-input.example.json", "utf8"));
const FROZEN_VECTORS = JSON.parse(readFileSync("tests/pr/gate-vectors.json", "utf8")) as {
  decideVectors: Array<{
    input: unknown;
    expected: { ok: true; verdict: unknown } | { ok: false; problems: string[] };
  }>;
  roundVectors: Array<[number, number]>;
};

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

  it("uses the pinned policy for a literal leading quote from Git -z", () => {
    const file = '"dir/a.ts';
    const policy = '"dir/POLICY.md';
    const ref = commitFile("Add quoted path", { [file]: "", [policy]: "# Policy\n" });
    git("rm", "-q", "--", policy);
    const result = spawnSync(
      process.execPath,
      ["dist/cli.js", "gate", "policy-chain", "--root", repo, "--ref", ref, "-z"],
      { input: git("ls-files", "-z", "--", file), encoding: "utf8", timeout: 4000 },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ref, paths: { [file]: [policy] } });
  });

  it.each(["", "  "])("rejects an explicit blank revision %j across policy reads", async (ref) => {
    commitFile("Add policy", { "POLICY.md": "# Policy\n" });
    const opts = { repo, branch: "main", since: SINCE, ref };
    expect(() => policyChain(repo, ["a.ts"], ref)).toThrow(/not a revision/);
    await expect(policyChainAsync(repo, ["a.ts"], ref)).rejects.toThrow(/not a revision/);
    expect(() => health(opts)).toThrow(/not a revision/);
    await expect(healthAsync(opts)).rejects.toThrow(/not a revision/);
    expect(() => setup(repo, ref)).toThrow(/not a revision/);
    await expect(setupAsync(repo, ref)).rejects.toThrow(/not a revision/);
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

describe("Frozen cross-differential parity: TS gate-engine.ts vs recorded Python reference (150 vectors + 152 rounding samples)", () => {
  it("produces byte-for-byte identical verdicts and errors across all 150 frozen reference vectors", () => {
    expect(FROZEN_VECTORS.decideVectors).toHaveLength(150);
    for (let i = 0; i < FROZEN_VECTORS.decideVectors.length; i++) {
      const vec = FROZEN_VECTORS.decideVectors[i];
      if (!vec) continue;
      let ts: { ok: true; verdict: unknown } | { ok: false; problems: string[] };
      try {
        ts = { ok: true, verdict: decide(vec.input) };
      } catch (err) {
        if (err instanceof InputError) ts = { ok: false, problems: err.problems };
        else throw err;
      }
      expect(ts, `Mismatch on frozen vector #${i}`).toEqual(vec.expected);
    }
  });

  it("enforces symlink-plus-parent traversal and null-byte containment identically to os.path.realpath", () => {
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

      expect(() => policyChain(repo, ["escape/../secret.txt"])).toThrow(/outside/);
      const tsChain = policyChain(repo, ["shortcut/../file.ts"]).paths["shortcut/../file.ts"];
      expect(tsChain).toEqual(["sub/deep/POLICY.md", "POLICY.md"]);
      expect(() => policyChain(repo, ["a\0b.ts"])).toThrow(/null byte/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("rejects stale via:session + unverified head approval in verifyPr (R95)", () => {
    const data = hit(example(), "policy");
    approve(data, "owner", OLD, { via: "session" });
    approve(data, "owner", HEAD);

    const states = [
      { headRefOid: HEAD, isDraft: false, reviews: [] },
      {
        headRefOid: HEAD,
        isDraft: false,
        reviews: [{ author: { login: "owner" }, state: "APPROVED", commit: { oid: OLD } }],
      },
    ];
    const tsBase = decide(data);
    for (const st of states) {
      const tsVerdict = verifyPr(data, tsBase, st);
      expect(tsVerdict.may_land).toBe(false);
      expect(tsVerdict.session_approvals).toEqual([]);
      expect(tsVerdict.verified_pr).toBe(true);
      expect(tsVerdict.blocked_by).toContain(
        "approval by owner: GitHub shows no approving review at the SHA the input names",
      );
    }
  });

  it("matches frozen IEEE-754 half-to-even rounding across all 152 reference samples (R84)", () => {
    expect(roundHalfToEven1((1 * 1000) / 20000)).toBe(0.1);
    expect(roundHalfToEven1(1.15)).toBe(1.1);
    expect(FROZEN_VECTORS.roundVectors.length).toBe(152);
    for (const [sample, expected] of FROZEN_VECTORS.roundVectors) {
      expect(roundHalfToEven1(sample), `sample ${sample}`).toBe(expected);
    }
  });

  it("handles bare CR outcomes.jsonl with exact line numbers (R86)", () => {
    const dir = mkdtempSync(join(tmpdir(), "pulse-cr-outcomes-"));
    try {
      const ledgerPath = join(dir, "outcomes.jsonl");
      const row1 = { id: "O1", kind: "incident", status: "open", class_at_merge: 0 };
      const row2 = { id: "O2", kind: "revert", status: "closed", class_at_merge: 1 };
      writeFileSync(ledgerPath, `${JSON.stringify(row1)}\r${JSON.stringify(row2)}\r`, "utf8");
      expect(readOutcomes(ledgerPath)).toEqual([row1, row2]);

      writeFileSync(ledgerPath, `${JSON.stringify(row1)}\r{bad json\r`, "utf8");
      expect(() => readOutcomes(ledgerPath)).toThrow(/:2: not JSON/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles relative repo paths, nonexistent repo errors, batched merges, and >8 MiB output in async git helpers (R83, R85, EN12)", async () => {
    const base = mkdtempSync(join(tmpdir(), "pulse-async-git-parity-"));
    const repo = join(base, "sub", "repo");
    mkdirSync(repo, { recursive: true });
    const origCwd = process.cwd();
    let day = 1;
    const git = (...args: string[]) => {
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
    };

    try {
      git("init", "-q", "-b", "main");
      writeFileSync(join(repo, "a.txt"), "1\n");
      git("add", ".");
      git("commit", "-qm", "init");

      day += 1;
      git("switch", "-q", "-c", "feat-a");
      writeFileSync(join(repo, "a.txt"), "2\n");
      git("commit", "-qam", "feat a");
      const featSha = git("rev-parse", "HEAD");
      git("switch", "-q", "main");
      day += 1;
      git("merge", "-q", "--no-ff", "feat-a", "-m", "Merge feat-a");

      day += 1;
      git("switch", "-q", "-c", "rev-a");
      git("revert", "--no-edit", featSha);
      const revCommit = git("rev-parse", "HEAD");
      git("switch", "-q", "main");
      day += 1;
      git("merge", "-q", "--no-ff", "rev-a", "-m", "Merge rev-a");

      day += 1;
      git("switch", "-q", "-c", "follow-up", revCommit);
      writeFileSync(join(repo, "b.txt"), "ok\n");
      git("add", "b.txt");
      git("commit", "-qm", "follow-up after revert");
      git("switch", "-q", "main");
      day += 1;
      git("merge", "-q", "--no-ff", "follow-up", "-m", "Merge follow-up");

      process.chdir(base);
      const syncRows = landedChanges("sub/repo", "main", "2026-11-01T00:00:00+00:00");
      const asyncRows = await landedChangesAsync("sub/repo", "main", "2026-11-01T00:00:00+00:00");
      expect(syncRows).toEqual(asyncRows);
      expect(asyncRows).toHaveLength(4);
      expect(asyncRows.filter((r) => r.revert)).toHaveLength(1);
      expect(asyncRows.find((r) => r.revert)?.subject).toBe("Merge rev-a");

      const missingErr = await landedChangesAsync(
        join(base, "does-not-exist"),
        "main",
        "2026-11-01T00:00:00+00:00",
      ).catch((e) => e);
      expect(missingErr).toBeInstanceOf(InputError);
      expect(missingErr.message).not.toContain("not found on PATH");
      expect(missingErr.message).toMatch(/rev-parse|cannot change/i);

      const blobSha = execFileSync("git", ["-C", repo, "hash-object", "-w", "--stdin"], {
        input: "# policy\n",
        encoding: "utf8",
      }).trim();
      const leafEntries = Array.from({ length: 400 }, (_, i) => {
        const name = `file-${String(i).padStart(4, "0")}-${"x".repeat(80)}.txt`;
        return `100644 blob ${blobSha}\t${name}`;
      }).join("\n");
      const leafTree = execFileSync("git", ["-C", repo, "mktree"], {
        input: `${leafEntries}\n`,
        encoding: "utf8",
      }).trim();
      const rootEntries = [
        `100644 blob ${blobSha}\tPOLICY.md`,
        ...Array.from({ length: 240 }, (_, i) => {
          const dirName = `dir-${String(i).padStart(4, "0")}-${"y".repeat(20)}`;
          return `040000 tree ${leafTree}\t${dirName}`;
        }),
      ].join("\n");
      const bigTree = execFileSync("git", ["-C", repo, "mktree"], {
        input: `${rootEntries}\n`,
        encoding: "utf8",
      }).trim();
      const bigCommit = execFileSync(
        "git",
        ["-C", repo, "commit-tree", bigTree, "-m", "large monorepo tree"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Gate Test",
            GIT_AUTHOR_EMAIL: "gate-test@example.invalid",
            GIT_COMMITTER_NAME: "Gate Test",
            GIT_COMMITTER_EMAIL: "gate-test@example.invalid",
          },
        },
      ).trim();

      const lsSize = execFileSync(
        "git",
        ["-C", repo, "ls-tree", "-r", "--name-only", "-z", bigCommit, "--"],
        { maxBuffer: 16 * 1024 * 1024 },
      ).byteLength;
      expect(lsSize).toBeGreaterThan(8 * 1024 * 1024);
      expect(lsSize).toBeLessThan(16 * 1024 * 1024);

      const bigChain = await policyChainAsync(repo, ["dir-0000/file.txt"], bigCommit);
      expect(bigChain.paths["dir-0000/file.txt"]).toEqual(["POLICY.md"]);
    } finally {
      process.chdir(origCwd);
      rmSync(base, { recursive: true, force: true });
    }
  });
});
