import { execFileSync } from "node:child_process";
const result = JSON.parse(
  execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  }),
);
const manifest = Array.isArray(result) ? result[0] : result["pulse-agent"];
const paths = new Set(manifest.files.map((f) => f.path));
for (const path of [
  "dist/cli.js",
  "dist/shepherd-worker.js",
  "docs/consolidation.md",
  "vendor/pr-shepherd/bin/index.mjs",
  "vendor/pr-shepherd/bin/api.mjs",
  "vendor/pr-shepherd/bin/github/gql/batch-pr.gql",
  "vendor/pr-shepherd/LICENSE",
  "vendor/autonomous-pr/scripts/gate.py",
  "vendor/autonomous-pr/LICENSE",
  "skills/pulse/SKILL.md",
]) {
  if (!paths.has(path)) throw new Error(`Missing package file: ${path}`);
}
console.log(`Package includes ${paths.size} files, including both engines and their licenses`);
