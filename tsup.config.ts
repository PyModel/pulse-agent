import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsup";

const SHEBANG = "#!/usr/bin/env node\n";
const cliEntryPath = fileURLToPath(new URL("./dist/cli.js", import.meta.url));

const pkg = JSON.parse(
  readFileSync(fileURLToPath(new URL("./package.json", import.meta.url)), "utf-8"),
) as { version: string };

const shared = {
  format: ["esm"] as ["esm"],
  target: "node24" as const,
  clean: false,
  splitting: true,
  shims: true,
  external: ["@opentui/core", "#engine-cli"],
  define: {
    __PULSE_VERSION__: JSON.stringify(pkg.version),
    __PULSE_SKILL__: JSON.stringify(
      readFileSync(new URL("./skills/pulse/SKILL.md", import.meta.url), "utf8"),
    ),
  },
};

export default defineConfig([
  {
    ...shared,
    entry: {
      cli: "src/cli.ts",
    },
    async onSuccess() {
      const source = readFileSync(cliEntryPath, "utf8");
      if (!source.startsWith(SHEBANG)) {
        writeFileSync(cliEntryPath, `${SHEBANG}${source}`, "utf8");
      }
      chmodSync(cliEntryPath, 0o755);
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
]);
