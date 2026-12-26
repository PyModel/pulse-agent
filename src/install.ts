// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
// Finds the global npm install that owns this copy of Pulse, and the update that replaces it.
//
// Updates never touch the files npm installed. Pulse loads code on demand, so replacing them would
// break an MCP server or monitor that is still running. Each version gets its own directory:
//
//   <data>/pulse-agent/<install>/active.json      which version starts next
//   <data>/pulse-agent/<install>/last-check.json  when Pulse last checked, and any error
//   <data>/pulse-agent/<install>/auto-update-off  present when the user turned updates off
//   <data>/pulse-agent/<install>/versions/<v>/    a verified version with its dependencies
import { hash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PACKAGE = "@pymodel/pulse-agent";
const GLOBAL_SUFFIX = join(sep, "lib", "node_modules", PACKAGE);
const VERSION_RE = /^\d+\.\d+\.\d+$/;

export interface Install {
  /** The package directory npm installed. */
  root: string;
  /** Where Pulse keeps updates for that install. */
  home: string;
}

interface Active {
  root: string;
  /** Identifies one npm install, so that a later `npm install --global` takes over again. */
  stamp: number;
  version: string;
}

export function isVersion(value: unknown): value is string {
  return typeof value === "string" && VERSION_RE.test(value);
}

export function compareVersions(a: string, b: string): number {
  return a.localeCompare(b, "en", { numeric: true });
}

export function packageDir(directory: string): string {
  return join(directory, "node_modules", PACKAGE);
}

export function versionDir(install: Install, version: string): string {
  return join(install.home, "versions", version);
}

export function installStamp(root: string): number {
  return statSync(join(root, "package.json")).ctimeMs;
}

export function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function ownRoot(): string {
  return realpathSync(fileURLToPath(new URL("..", import.meta.url)));
}

function dataHome(root: string): string {
  const xdg = process.env.XDG_DATA_HOME;
  const data = xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".local", "share");
  return join(data, "pulse-agent", hash("sha256", root).slice(0, 16));
}

function readActive(home: string): Active | null {
  const active = readJson(join(home, "active.json")) as Active | null;
  if (typeof active?.root !== "string" || typeof active.stamp !== "number") return null;
  return isVersion(active.version) ? active : null;
}

/** Code in a directory that another account can write must not run, for example under sudo. */
function isPrivate(home: string): boolean {
  const stat = lstatSync(home, { throwIfNoEntry: false });
  return !!stat?.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o022) === 0;
}

/** Entry point of the update that replaces this copy, or null to run this copy. */
export function activeEntry(root = ownRoot()): string | null {
  try {
    const home = dataHome(root);
    const active = readActive(home);
    if (!active || active.root !== root || !isPrivate(home)) return null;
    const own = readJson(join(root, "package.json")) as { version?: unknown } | null;
    if (!isVersion(own?.version) || compareVersions(active.version, own.version) <= 0) return null;
    if (active.stamp !== installStamp(root)) return null;
    const entry = join(packageDir(versionDir({ root, home }, active.version)), "dist", "cli.js");
    return existsSync(entry) ? pathToFileURL(entry).href : null;
  } catch {
    return null;
  }
}

function isGlobalInstall(root: string): boolean {
  if (!root.endsWith(GLOBAL_SUFFIX)) return false;
  const command = join(root.slice(0, -GLOBAL_SUFFIX.length), "bin", "pulse");
  return existsSync(command) && realpathSync(command) === join(root, "dist", "cli.js");
}

/**
 * The global npm install behind this copy. Null for a source checkout, a project dependency, npx
 * and other package managers, which control the version themselves.
 */
export function findInstall(root = ownRoot()): Install | null {
  try {
    if (isGlobalInstall(root)) return { root, home: dataHome(root) };
    const directory = dirname(dirname(dirname(root)));
    const home = dirname(dirname(directory));
    if (root !== packageDir(directory) || basename(dirname(directory)) !== "versions") return null;
    const active = readActive(home);
    return active && isGlobalInstall(active.root) ? { root: active.root, home } : null;
  } catch {
    return null;
  }
}
