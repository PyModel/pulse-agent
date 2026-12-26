import type { ClassifyRule } from "pulse-agent/engine/classify";

const rule: ClassifyRule = (item) => {
  if (item.author !== "gemini-code-assist") return null;
  if (item.kind !== "pr-comment") return null;
  if (!/You have reached your daily quota limit/i.test(item.body)) return null;
  return { autoResolve: true, suppress: true, reason: "gemini quota notice" };
};

export default rule;
