// Pack Pulse Agent, prove that the tarball installs and starts, and write its checksum.
// Usage: node scripts/pack-release.mjs VERSION OUTPUT_DIR
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [version, output] = process.argv.slice(2);
if (!version || !output) throw new Error("Usage: pack-release.mjs VERSION OUTPUT_DIR");
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
if (pkg.version !== version) {
  throw new Error(`Release ${version} does not match package.json ${pkg.version}`);
}

const run = (command, args, cwd) =>
  execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

const outDir = resolve(output);
mkdirSync(outDir, { recursive: true });
run("npm", ["pack", "--silent", "--ignore-scripts", "--pack-destination", outDir]);
// npm names a scoped tarball after its scope and package.
const tarball = `${pkg.name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
const digest = hash("sha256", readFileSync(join(outDir, tarball)));

const consumer = mkdtempSync(join(tmpdir(), "pulse-release-"));
try {
  writeFileSync(join(consumer, "package.json"), '{ "private": true, "type": "module" }\n');
  run(
    "npm",
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", join(outDir, tarball)],
    consumer,
  );
  const pulse = join(consumer, "node_modules/.bin/pulse");
  const reported = run(pulse, ["--version"], consumer).trim();
  if (reported !== version) throw new Error(`The installed CLI reports ${reported}`);
  run(pulse, ["engine", "--version"], consumer);
  const entries = Object.keys(pkg.exports).map((path) => path.replace(/^\./, pkg.name));
  const imports = entries.map((entry) => `await import(${JSON.stringify(entry)});`).join("\n");
  run(process.execPath, ["--input-type=module", "--eval", imports], consumer);
} finally {
  rmSync(consumer, { recursive: true, force: true });
}

writeFileSync(join(outDir, `${tarball}.sha256`), `${digest}  ${tarball}\n`);
console.log(`Packed ${tarball} (sha256 ${digest})`);
