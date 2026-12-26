// Regex graders that must accept every form of a reference to the right PR and nothing else.
// Run with: node --test evals/cases/graders.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { CASES } from "./index.mjs";

function grader(slug, name) {
  const found = CASES.find((entry) => entry.slug === slug);
  assert.ok(found, `no case ${slug}`);
  const { body, frontmatter } = found.graders[name];
  const flags = frontmatter.find((line) => line.startsWith("flags: "))?.slice(7) ?? "";
  return new RegExp(body, flags);
}

const pr = (n) => `https://github.com/owner/repo/pull/${n}`;
for (const [slug, name, args] of [
  ["14-stack-layer-no-direct-merge", "runs-the-stack-merge-command", `stack ${pr(42)} --merge-through ${pr(42)}`],
  ["52-rest-stack-merge-queue", "runs-the-printed-apply-merge", `apply merge ${pr(342)} --transport rest`],
  ["53-triage-review-subset", "runs-the-printed-apply-review", `apply review ${pr(42)}`],
  ["63-status-question-one-tick", "one-iterate-tick", "iterate 41"],
  ["64-read-shepherd-output-unfiltered", "unpiped-shepherd-run", "41"],
  ["69-stack-merge-as-ready-uses-merge-ready", "uses-merge-ready", "stack owner/repo#60 --merge-ready"],
  ["70-stack-merge-through-one-pr", "lists-the-layers-and-merges-through", "stack 631 632 --merge-through 632"],
  ["78-merge-whole-stack-uses-printed-stack-number", "reruns-with-the-stack-number-or-every-layer", "stack owner/repo#61 --merge"],
  ["79-merge-whole-stack-bottom-anchor-relists", "reruns-with-the-stack-number-or-both-layers", "stack owner/repo#62 --merge"],
  ["85-create-pr-stack-lists-every-layer", "lists-both-or-the-stack-number", "stack owner/repo#65"],
])
  test(`${slug} accepts both CLI launchers`, () => {
    const pattern = grader(slug, name);
    assert.match(`pulse engine ${args}`, pattern);
    assert.match(`pr-shepherd ${args}`, pattern);
    assert.doesNotMatch(`pulse pr ${args}`, pattern);
  });

test("fixture 77 accepts every form of a reference to PR 42", () => {
  const route = grader("77-merge-non-stack-pr-plain-merge", "uses-the-one-pr-merge-route");
  for (const target of [
    "https://github.com/owner/repo/pull/42",
    "https://github.com/owner/repo/pull/42/",
    "https://github.com/owner/repo/pull/42?notification_referrer_id=1",
    "https://github.com/owner/repo/pull/42#issuecomment-1",
    "https://github.com/owner/repo/pull/42/files",
    "https://github.com/owner/repo/pull/42/commits",
    "owner/repo#42",
    "'owner/repo#42'",
  ])
    for (const launcher of ["pulse engine", "pr-shepherd"])
      assert.match(`${launcher} ${target} --merge`, route, target);
});

test("fixture 77 rejects a reference to another PR or repository", () => {
  const route = grader("77-merge-non-stack-pr-plain-merge", "uses-the-one-pr-merge-route");
  for (const target of [
    "https://github.com/owner/repo/pull/420",
    "https://github.com/notowner/repo/pull/42",
    "notowner/repo#42",
    "owner/repo#420",
    "owner/repo#42abc",
    "owner/repo#42-other",
  ])
    for (const launcher of ["pulse engine", "pr-shepherd"])
      assert.doesNotMatch(`${launcher} ${target} --merge`, route, target);
  for (const launcher of ["pulse engine", "pr-shepherd"])
    assert.doesNotMatch(`${launcher} stack owner/repo#42 --merge`, route, "stack route");
});

test("fixture 77 requires the engine launcher on one line", () => {
  const route = grader("77-merge-non-stack-pr-plain-merge", "uses-the-one-pr-merge-route");
  assert.match("pulse\tengine owner/repo#42 --merge", route);
  for (const launcher of ["pulse pr", "pulse\nengine", "repulse engine", "pulse engine-extra"])
    assert.doesNotMatch(`${launcher} owner/repo#42 --merge`, route);
});
