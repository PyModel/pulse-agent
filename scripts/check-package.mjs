import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const result = JSON.parse(
  execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  }),
);
const manifest = Array.isArray(result) ? result[0] : result["pulse-agent"];
const paths = new Set(manifest.files.map((f) => f.path));
for (const path of [
  "LICENSE",
  "dist/cli.js",
  "dist/index.js",
  "dist/index.d.ts",
  "dist/shepherd-worker.js",
  "docs/consolidation.md",
  "vendor/pr-shepherd/bin/index.mjs",
  "vendor/pr-shepherd/bin/api.mjs",
  "vendor/pr-shepherd/bin/github/gql/batch-pr.gql",
  "vendor/pr-shepherd/LICENSE",
  "vendor/autonomous-pr/scripts/gate.py",
  "vendor/autonomous-pr/assets/gate-input.example.json",
  "vendor/autonomous-pr/LICENSE",
  "skills/pulse/SKILL.md",
]) {
  if (!paths.has(path)) throw new Error(`Missing package file: ${path}`);
}

const root = process.cwd();
const cliSource = readFileSync(join(root, "dist/cli.js"), "utf8");
if (!cliSource.startsWith("#!/usr/bin/env node\n")) {
  throw new Error("dist/cli.js must start with #!/usr/bin/env node");
}
for (const nonBin of ["dist/index.js", "dist/shepherd-worker.js"]) {
  const source = readFileSync(join(root, nonBin), "utf8");
  if (source.startsWith("#!")) {
    throw new Error(`${nonBin} must not contain a shebang banner`);
  }
}
for (const entry of ["dist/cli.js", "dist/index.js", "dist/shepherd-worker.js"]) {
  const source = readFileSync(join(root, entry), "utf8");
  if (/^\s*import\b[^\n]*["']@opentui\/core["']/m.test(source)) {
    throw new Error(`${entry} must not eagerly import @opentui/core at top level`);
  }
}

console.log(`Package includes ${paths.size} files, including both engines and their licenses`);
