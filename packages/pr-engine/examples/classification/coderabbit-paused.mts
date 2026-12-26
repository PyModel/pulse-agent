import type { ClassifyRule } from "pulse-agent/engine/classify";

const rule: ClassifyRule = (item) => {
  if (item.kind !== "pr-comment") return null;
  if (item.author !== "coderabbitai") return null;
  if (!/Reviews paused/i.test(item.body)) return null;
  return { autoResolve: true, suppress: true, reason: "coderabbit paused" };
};

export default rule;
