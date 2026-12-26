import { describe, it, expect } from "vitest";
import { renderResolveCommand } from "./iterate/render.mts";
import { registerIterateHooks } from "../../test-helpers/commands/iterate-test-support.mts";

registerIterateHooks();

describe("renderResolveCommand", () => {
  it("quotes $CHANGE_MESSAGE so a substituted sentence stays one argument", () => {
    const joined = renderResolveCommand({
      argv: [
        "pulse",
        "engine",
        "apply",
        "review",
        "42",
        "--dismiss-review-ids",
        "r-1",
        "--message",
        "$CHANGE_MESSAGE",
      ],
      requiresHeadSha: false,
      requiresDismissMessage: true,
      hasMutations: true,
    });
    expect(joined).toBe(
      'pulse engine apply review 42 --dismiss-review-ids r-1 --message "$CHANGE_MESSAGE"',
    );
  });
  it("appends --require-sha HEAD when requiresHeadSha is true", () => {
    const joined = renderResolveCommand({
      argv: ["pulse", "engine", "apply", "review", "42", "--resolve-thread-ids", "t-1"],
      requiresHeadSha: true,
      requiresDismissMessage: false,
      hasMutations: true,
    });
    expect(joined).toBe("pulse engine apply review 42 --resolve-thread-ids t-1 --require-sha HEAD");
  });
  it("omits --require-sha when requiresHeadSha is false (noise-only path)", () => {
    const joined = renderResolveCommand({
      argv: ["pulse", "engine", "apply", "review", "42", "--minimize-comment-ids", "c-noise"],
      requiresHeadSha: false,
      requiresDismissMessage: false,
      hasMutations: true,
    });
    expect(joined).toBe("pulse engine apply review 42 --minimize-comment-ids c-noise");
  });
  it("quotes whitespace-bearing args defensively", () => {
    const joined = renderResolveCommand({
      argv: ["pulse", "engine", "apply", "review", "42", "--message", "hello world"],
      requiresHeadSha: false,
      requiresDismissMessage: false,
      hasMutations: false,
    });
    expect(joined).toBe('pulse engine apply review 42 --message "hello world"');
  });
});
