// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
// Downloads, verifies and activates new versions. See `install.ts` for where they are kept.
import { spawn } from "node:child_process";
import { X509Certificate } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runProcess } from "./core/executor.js";
import { checkStateDirectory, replaceState } from "./core/state.js";
import {
  type Install,
  PACKAGE,
  compareVersions,
  findInstall,
  installStamp,
  isVersion,
  packageDir,
  readJson,
  versionDir,
} from "./install.js";
import { redact, stripTerminalControl } from "./util.js";
import { VERSION } from "./version.js";

const DAY_MS = 86_400_000;
const CHECK_INTERVAL_MS = DAY_MS;
/** Malicious releases are usually found within hours, so automatic updates wait this long. */
export const AUTO_UPDATE_AGE_MS = 3 * DAY_MS;
/** A process may still run an old version, so keep it for a while after its replacement. */
const KEEP_OLD_VERSION_MS = 30 * DAY_MS;
/** Older versions cannot report who signed a package. */
const MIN_NPM_VERSION = "11.12.0";
const NPM_TIMEOUT_MS = 5 * 60_000;
const START_TIMEOUT_MS = 30_000;
const MAX_ERROR_CHARS = 300;
/** The only workflow whose signature Pulse accepts, on the only branch that releases. */
export const RELEASE_SIGNER =
  "URI:https://github.com/PyModel/pulse-agent/.github/workflows/release.yml@refs/heads/main";
const PROVENANCE = "https://slsa.dev/provenance/v1";

export interface LastCheck {
  at: string;
  error?: string;
}

const lastCheckPath = (install: Install) => join(install.home, "last-check.json");
const switchPath = (install: Install) => join(install.home, "auto-update-off");

export function readLastCheck(install: Install): LastCheck | null {
  const last = readJson(lastCheckPath(install)) as LastCheck | null;
  if (typeof last?.at !== "string" || Number.isNaN(Date.parse(last.at))) return null;
  return { at: last.at, ...(typeof last.error === "string" ? { error: last.error } : {}) };
}

function writeLastCheck(install: Install, error?: string): void {
  checkStateDirectory(install.home, true);
  replaceState(lastCheckPath(install), JSON.stringify({ at: new Date().toISOString(), error }));
}

export function setAutoUpdate(install: Install, on: boolean): void {
  checkStateDirectory(install.home, true);
  if (on) rmSync(switchPath(install), { force: true });
  else writeFileSync(switchPath(install), "");
}

export function autoUpdateEnabled(install: Install, env = process.env): boolean {
  return (
    !/^(0|false|off|no)$/i.test(env.PULSE_AUTO_UPDATE ?? "") && !existsSync(switchPath(install))
  );
}

/** Start a detached check when one is due. It must never delay or fail the user's command. */
export function startAutoUpdate(install = findInstall(), env = process.env): boolean {
  try {
    // CI, project scripts and jobs that Pulse runs need a version that stays the same.
    if (!install || env.CI || env.PULSE_RUN || env.npm_lifecycle_event) return false;
    if (!autoUpdateEnabled(install, env)) return false;
    const last = Date.parse(readLastCheck(install)?.at ?? "");
    const age = Date.now() - last;
    if (age >= 0 && age < CHECK_INTERVAL_MS) return false;
    writeLastCheck(install);
    const child = spawn(
      process.execPath,
      [join(install.root, "dist", "cli.js"), "update", "--background"],
      { cwd: install.home, detached: true, stdio: "ignore", env },
    );
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function run(binary: string, args: string[], cwd: string, timeoutMs: number) {
  const label = `${binary === process.execPath ? "pulse" : binary} ${args.slice(0, 2).join(" ")}`;
  const result = await runProcess(binary, args, { cwd, timeoutMs, env: process.env });
  if (result.timedOut) throw new Error(`${label} timed out`);
  return { ...result, label };
}

async function npm(args: string[], cwd: string): Promise<string> {
  const { exitCode, stdout, stderr, label } = await run("npm", args, cwd, NPM_TIMEOUT_MS);
  if (exitCode === 0) return stdout;
  const detail = redact(stripTerminalControl(stderr)).replace(/\s+/g, " ").trim();
  throw new Error(`${label} failed: ${detail.slice(0, MAX_ERROR_CHARS) || `exit ${exitCode}`}`);
}

interface Release {
  version: string;
  publishedAt: string;
}

/**
 * The newest release after `current` that is at least `minAgeMs` old. The `latest` tag is the upper
 * limit, so moving it back stops a bad release from spreading.
 */
export function pickRelease(registry: unknown, current: string, minAgeMs: number): Release | null {
  const { time, "dist-tags": tags } = registry as {
    time?: Record<string, string>;
    "dist-tags"?: { latest?: string };
  };
  const latest = tags?.latest;
  if (!time || !isVersion(latest)) throw new Error("npm returned no release information");
  const newest = Object.keys(time)
    .filter((version) => {
      if (!isVersion(version) || compareVersions(version, latest) > 0) return false;
      if (compareVersions(version, current) <= 0) return false;
      return Date.now() - Date.parse(time[version] ?? "") >= minAgeMs;
    })
    .sort(compareVersions)
    .at(-1);
  return newest ? { version: newest, publishedAt: time[newest] ?? "" } : null;
}

interface SignatureAudit {
  invalid?: { name: string }[];
  missing?: { name: string }[];
  verified?: {
    name: string;
    version: string;
    attestationBundles?: {
      predicateType: string;
      bundle: { verificationMaterial?: { certificate?: { rawBytes?: string } } };
    }[];
  }[];
}

/** Require valid signatures on every package, and our release workflow's signature on Pulse. */
export function checkSignatures(report: unknown, version: string, signer = RELEASE_SIGNER): void {
  const { invalid, missing, verified } = report as SignatureAudit;
  if (!invalid || !missing) throw new Error("npm returned no signature report");
  const bad = [...invalid, ...missing].map(({ name }) => name);
  if (bad.length > 0) throw new Error(`Missing or invalid npm signature: ${bad.join(", ")}`);
  const pulse = verified?.find((entry) => entry.name === PACKAGE && entry.version === version);
  // npm has already checked the certificate chain and that it covers this exact tarball.
  const signed = pulse?.attestationBundles?.some(({ predicateType, bundle }) => {
    const certificate = bundle.verificationMaterial?.certificate?.rawBytes;
    if (predicateType !== PROVENANCE || !certificate) return false;
    return new X509Certificate(Buffer.from(certificate, "base64")).subjectAltName === signer;
  });
  if (!signed) {
    throw new Error(`${PACKAGE}@${version} is not signed by its release workflow`);
  }
}

async function download(install: Install, release: Release, staging: string): Promise<void> {
  const { version, publishedAt } = release;
  const npmVersion = (await npm(["--version"], staging)).trim();
  if (compareVersions(npmVersion, MIN_NPM_VERSION) < 0) {
    throw new Error(
      `npm ${npmVersion} cannot verify updates. Run \`npm install --global npm@latest\` first`,
    );
  }
  // Resolve dependencies as of the release, so that every user gets the set it was tested with.
  await npm(
    [
      "install",
      `${PACKAGE}@${version}`,
      `--before=${publishedAt}`,
      "--engine-strict",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
    ],
    staging,
  );
  const audit = await run(
    "npm",
    ["audit", "signatures", "--json", "--include-attestations"],
    staging,
    NPM_TIMEOUT_MS,
  );
  let report: unknown;
  try {
    report = JSON.parse(audit.stdout);
  } catch {
    throw new Error("npm audit signatures returned no report");
  }
  checkSignatures(report, version);
  const cli = join(packageDir(staging), "dist", "cli.js");
  const started = await run(process.execPath, [cli, "--version"], staging, START_TIMEOUT_MS);
  if (started.exitCode !== 0 || started.stdout.trim() !== version) {
    throw new Error(`${PACKAGE}@${version} does not start on this computer`);
  }
  try {
    renameSync(staging, versionDir(install, version));
  } catch (error) {
    // Another update finished first. A version directory only ever appears complete.
    if (!existsSync(versionDir(install, version))) throw error;
  }
}

function removeOldVersions(install: Install, keep: string): void {
  const versions = join(install.home, "versions");
  for (const name of readdirSync(versions)) {
    const path = join(versions, name);
    if (name === keep || Date.now() - statSync(path).mtimeMs < KEEP_OLD_VERSION_MS) continue;
    // Rename first, so that an interrupted removal never leaves half a version behind.
    const doomed = name.startsWith(".") ? path : join(versions, `.old-${name}`);
    if (doomed !== path) renameSync(path, doomed);
    rmSync(doomed, { recursive: true, force: true });
  }
}

function activate(install: Install, version: string): void {
  const active = { root: install.root, stamp: installStamp(install.root), version };
  replaceState(join(install.home, "active.json"), JSON.stringify(active));
  const now = new Date();
  const previous = versionDir(install, VERSION);
  if (existsSync(previous)) utimesSync(previous, now, now);
  removeOldVersions(install, version);
}

/** Install the newest eligible release for the next start. Returns null when there is none. */
export async function update(install: Install, minAgeMs = 0): Promise<string | null> {
  try {
    const versions = join(install.home, "versions");
    checkStateDirectory(versions, true);
    const staging = mkdtempSync(join(versions, ".staging-"));
    let version: string | null = null;
    try {
      // A package of its own keeps npm from reading the user's project and its .npmrc.
      writeFileSync(join(staging, "package.json"), '{ "private": true }\n');
      const registry = await npm(["view", PACKAGE, "time", "dist-tags", "--json"], staging);
      const release = pickRelease(JSON.parse(registry), VERSION, minAgeMs);
      if (release) {
        const spec = `${PACKAGE}@${release.version}`;
        const deprecated = await npm(["view", spec, "deprecated", "--json"], staging);
        if (!deprecated.trim()) {
          if (!existsSync(versionDir(install, release.version)))
            await download(install, release, staging);
          activate(install, release.version);
          version = release.version;
        }
      }
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    writeLastCheck(install);
    return version;
  } catch (error) {
    writeLastCheck(install, error instanceof Error ? error.message : String(error));
    throw error;
  }
}
