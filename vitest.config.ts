import { availableParallelism } from "node:os";
import { defineConfig, configDefaults } from "vitest/config";

const cli = "tests/pr/cli.test.ts";
const shared = { globals: true, testTimeout: 60_000 };

export default defineConfig({
  test: {
    root: ".",
    // This suite measures real CLI subprocesses against a four-second deadline.
    // Keep it separate from the burst of concurrent Git clones and shell fixtures.
    projects: [
      { test: { ...shared, name: "pr-cli", include: [cli], sequence: { groupOrder: 0 } } },
      {
        test: {
          ...shared,
          name: "pulse",
          include: ["tests/**/*.test.ts"],
          exclude: [...configDefaults.exclude, cli],
          sequence: { groupOrder: 1 },
        },
      },
    ],
    // Each integration worker can start several Git, shell and Node processes at once.
    maxWorkers: Math.max(1, Math.min(6, availableParallelism() - 1)),
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.tsx"],
    },
  },
});
