import { readFileSync, readdirSync } from "node:fs";
const engine = "packages/pr-engine";
const engineSources = [
  "src",
  "scripts",
  "test-helpers",
  "test-cases",
  "fixtures",
  "examples",
  "plugins",
  "evals",
];
for (const dir of ["src", "tests", "scripts", ...engineSources.map((dir) => `${engine}/${dir}`)]) {
  for (const path of readdirSync(dir, { recursive: true })) {
    if (!/\.[cm]?[jt]sx?$|\.py$/.test(path)) continue;
    const lines = readFileSync(`${dir}/${path}`, "utf8").trimEnd().split("\n").length;
    if (lines > 1000) {
      console.error(`${dir}/${path}`, lines);
      process.exitCode = 1;
    }
  }
}
