import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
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
  "assets/banner.svg",
  ".pulse.example.yml",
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

for (const path of paths) {
  if (path === "docs/storm-patterns.md") {
    throw new Error(`Unexpected legacy doc in package: ${path}`);
  }
  if (path.startsWith("vendor/pr-shepherd/docs/")) {
    throw new Error(`Unexpected vendored docs file in package: ${path}`);
  }
  if (path.startsWith("vendor/pr-shepherd/") && path.endsWith(".d.mts")) {
    throw new Error(`Unexpected vendored declaration file in package: ${path}`);
  }
}

const root = process.cwd();
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const skillSource = readFileSync(join(root, "skills/pulse/SKILL.md"), "utf8");
const exportedSkill = execFileSync(
  process.execPath,
  [join(root, "dist/cli.js"), "integrate", "--format", "skill"],
  { encoding: "utf8" },
);
if (exportedSkill !== skillSource) {
  throw new Error("The bundled CLI skill differs from skills/pulse/SKILL.md");
}

const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillSource);
const skillVersionMatch = frontmatter?.[1].match(/^version:\s*["']?([^"'\r\n#]+?)["']?\s*$/m);
if (!skillVersionMatch) {
  throw new Error("skills/pulse/SKILL.md frontmatter must declare version");
}
if (skillVersionMatch[1].trim() !== pkg.version) {
  throw new Error(
    `skills/pulse/SKILL.md version (${skillVersionMatch[1].trim()}) does not match package.json (${pkg.version})`,
  );
}

const distJsFiles = readdirSync(join(root, "dist"), { recursive: true })
  .map((entry) => String(entry).replaceAll("\\", "/"))
  .filter((entry) => /\.[cm]?js$/.test(entry))
  .sort();

if (!distJsFiles.includes("cli.js")) {
  throw new Error("Missing dist/cli.js");
}

for (const rel of distJsFiles) {
  const fullRel = `dist/${rel}`;
  const source = readFileSync(join(root, fullRel), "utf8");
  if (rel === "cli.js") {
    if (!source.startsWith("#!/usr/bin/env node\n")) {
      throw new Error("dist/cli.js must start with #!/usr/bin/env node");
    }
  } else if (source.startsWith("#!")) {
    throw new Error(`${fullRel} must not contain a shebang banner`);
  }
}

for (const entry of ["dist/cli.js", "dist/index.js", "dist/shepherd-worker.js"]) {
  const source = readFileSync(join(root, entry), "utf8");
  if (/^\s*import\b[^\n]*["']@opentui\/core["']/m.test(source)) {
    throw new Error(`${entry} must not eagerly import @opentui/core at top level`);
  }
}

console.log(`Package includes ${paths.size} files, including both engines and their licenses`);
