import { readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsup";

const pkg = JSON.parse(
  readFileSync(fileURLToPath(new URL("./package.json", import.meta.url)), "utf-8"),
) as { version: string };

const shared = {
  format: ["esm"] as ["esm"],
  target: "node24" as const,
  clean: false,
  splitting: true,
  shims: true,
  define: {
    __PULSE_VERSION__: JSON.stringify(pkg.version),
  },
};

export default defineConfig((options) => {
  if (!options.watch) {
    rmSync(fileURLToPath(new URL("./dist", import.meta.url)), {
      recursive: true,
      force: true,
    });
  }

  return [
    {
      ...shared,
      entry: {
        cli: "src/cli.ts",
      },
      banner: {
        js: "#!/usr/bin/env node",
      },
    },
    {
      ...shared,
      entry: {
        index: "src/index.ts",
        "shepherd-worker": "src/pr/shepherd-worker.ts",
      },
      dts: { entry: "src/index.ts" },
    },
  ];
});
