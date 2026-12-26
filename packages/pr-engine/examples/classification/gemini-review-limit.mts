import type { ClassifyRule } from "pulse-agent/engine/classify";

const rule: ClassifyRule = (item) => {
  if (item.author !== "gemini-code-assist") return null;
  if (item.kind !== "pr-comment") return null;
  if (!/Review limit reached/i.test(item.body)) return null;
  return { autoResolve: true, suppress: true, reason: "gemini review limit" };
};

export default rule;
