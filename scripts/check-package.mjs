import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const result = JSON.parse(
  execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  }),
);
const manifest = Array.isArray(result) ? result[0] : result["@pymodel/pulse-agent"];
const paths = new Set(manifest.files.map((f) => f.path));
const root = process.cwd();
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const engine = "packages/pr-engine";
const workspace = JSON.parse(readFileSync(join(engine, "package.json"), "utf8"));
if (!workspace.private || pkg.workspaces.length !== 1 || pkg.workspaces[0] !== engine) {
  throw new Error("The PR engine must be a private Pulse workspace");
}
for (const [name, version] of Object.entries(workspace.dependencies)) {
  if (version !== pkg.dependencies[name]) throw new Error(`Engine dependency drift: ${name}`);
}

function requireFile(path) {
  if (!paths.has(path)) throw new Error(`Missing package file: ${path}`);
}

for (const path of [
  "LICENSE",
  "licenses/pr-shepherd.LICENSE",
  "licenses/autonomous-pr.LICENSE",
  "assets/banner.svg",
  ".pulse.example.yml",
  "dist/cli.js",
  "dist/index.js",
  "dist/index.d.ts",
  "dist/shepherd-worker.js",
  "docs/consolidation.md",
  "docs/steward.md",
  "docs/follow.md",
  "docs/policy/README.md",
  "examples/gate-input.example.json",
  "skills/pulse/SKILL.md",
  `${engine}/package.json`,
  `${engine}/pr-shepherd.schema.json`,
  `${engine}/.claude-plugin/plugin.json`,
  `${engine}/.claude-plugin/marketplace.json`,
  `${engine}/.grok-plugin/marketplace.json`,
  `${engine}/plugins/pr-shepherd/.codex-plugin/plugin.json`,
  `${engine}/plugins/pr-shepherd/.claude-plugin/plugin.json`,
  `${engine}/plugins/pr-shepherd/hooks/poll-guard.mjs`,
  ...Object.values(pkg.imports).map((path) => path.slice(2)),
])
  requireFile(path);

for (const target of Object.values(pkg.exports)) {
  for (const path of Object.values(target)) requireFile(path.slice(2));
}
for (const file of readdirSync(`${engine}/src/github/gql`)) {
  if (file.endsWith(".gql")) requireFile(`${engine}/bin/github/gql/${file}`);
}
const references = `${engine}/plugins/pr-shepherd/skills/pr-shepherd/references`;
const playbooks = readdirSync(references).filter((file) => file.endsWith(".md"));
for (const file of playbooks) requireFile(`${references}/${file}`);

for (const path of paths) {
  if (/^(vendor|tests)\//.test(path) || path === "docs/storm-patterns.md" || path.endsWith(".py")) {
    throw new Error(`Unexpected package file: ${path}`);
  }
}
const cli = (...args) =>
  execFileSync(process.execPath, ["dist/cli.js", ...args], { encoding: "utf8", timeout: 15000 });
if (
  cli("engine", "--version").trim() !== workspace.version ||
  !cli("engine", "apply", "merge", "--help").includes("pulse engine apply merge")
) {
  throw new Error("Pulse did not forward the engine arguments");
}
if (!cli("follow", "--help").includes("--expect-head")) throw new Error("Missing follow command");
const listed = JSON.parse(cli("engine", "playbook", "--format", "json")).playbooks;
if (listed.length !== playbooks.length || !listed.includes("CI failure triage")) {
  throw new Error("The PR playbook catalog is incomplete");
}
const skillSource = readFileSync(join(root, "skills/pulse/SKILL.md"), "utf8");
const exportedSkill = cli("integrate", "--format", "skill");
if (
  !exportedSkill.includes(
    "https://github.com/PyModel/pulse-agent/blob/eedb52c28e7b10de6e790f52ebd43717f9b9515c/docs/follow.md",
  )
) {
  throw new Error("The standalone skill needs a portable follow guide link");
}
if (exportedSkill !== skillSource) {
  throw new Error("The bundled CLI skill differs from skills/pulse/SKILL.md");
}

const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillSource);
const skillVersionMatch = frontmatter?.[1].match(/^version:\s*(\S+) # x-release-please-version$/m);
if (!skillVersionMatch) {
  throw new Error(
    "skills/pulse/SKILL.md frontmatter must declare version with its release-please marker",
  );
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

async function verifyMcp(args, requiredTools, forbiddenTools) {
  const client = new Client({ name: "pulse-package-check", version: pkg.version });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(root, "dist/cli.js"), ...args],
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const names = new Set(tools.map((tool) => tool.name));
    for (const tool of requiredTools) {
      if (!names.has(tool)) throw new Error(`Missing ${tool} in pulse ${args.join(" ")}`);
    }
    for (const tool of forbiddenTools) {
      if (names.has(tool)) throw new Error(`Unexpected ${tool} in pulse ${args.join(" ")}`);
    }
  } finally {
    await client.close();
  }
}

const standard = ["pulse_pr_status", "pulse_gate_decide", "pulse_gate_policy_chain"];
const advanced = ["iterate", "stack", "apply", "playbook", "get_journal"];
await verifyMcp(["mcp"], standard, advanced);
await verifyMcp(["engine", "mcp"], advanced, standard);

console.log(
  `Package includes ${paths.size} files, including the PR engine, native gate and MIT notices`,
);
