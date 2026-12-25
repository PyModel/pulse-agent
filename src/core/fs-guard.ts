// SPDX-License-Identifier: MIT
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, parse, relative, sep } from "node:path";

export const DEFAULT_MAX_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_SYMLINK_HOPS = 40;
const SAFE_OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function normalizeSeparators(rawPath: string): string {
  return rawPath.replace(/\\/g, sep).replace(/\//g, sep);
}

function stripRootPrefix(pathStr: string, prefix: string): string {
  return prefix && pathStr.startsWith(prefix) ? pathStr.slice(prefix.length) : pathStr;
}

function statCandidateOrNull(candidate: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

function expandSymlinkTarget(
  candidate: string,
  rootPrefix: string,
  currentPrefix: string,
  stack: string[],
  queue: string[],
): string {
  const linkTarget = normalizeSeparators(readlinkSync(candidate));
  const linkRoot = parse(linkTarget).root;
  const nextParts = stripRootPrefix(linkTarget, linkRoot).split(sep).filter(Boolean);
  let nextPrefix = currentPrefix;
  if (isAbsolute(linkTarget)) {
    nextPrefix = linkRoot || rootPrefix;
    stack.length = 0;
  }
  queue.unshift(...nextParts);
  return nextPrefix;
}

/** True when `candidate` equals `root` or lies strictly beneath `root`. */
export function isPathInsideRoot(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !isAbsolute(rel))
  );
}

/**
 * Resolve `targetPath` relative to `rootDir` following symlinks component-by-component
 * BEFORE collapsing `..`, matching POSIX / Python `os.path.realpath(os.path.join(root, raw))`
 * even when trailing path components do not exist on disk.
 */
export function resolveRealPathLexical(rootDir: string, rawPath: string): string {
  if (rawPath.includes("\0")) {
    throw new Error("Invalid path containing null byte");
  }
  const realRoot = realpathSync(rootDir);
  const rootPrefix = parse(realRoot).root || sep;
  const normalizedRaw = normalizeSeparators(rawPath);
  const rawRoot = parse(normalizedRaw).root;
  const rawIsAbsolute = isAbsolute(normalizedRaw);
  let prefix = rawIsAbsolute ? rawRoot || rootPrefix : rootPrefix;
  const stack = rawIsAbsolute
    ? []
    : stripRootPrefix(realRoot, rootPrefix).split(sep).filter(Boolean);
  const queue = stripRootPrefix(normalizedRaw, rawRoot).split(sep).filter(Boolean);
  let hops = 0;

  while (queue.length > 0) {
    const part = queue.shift() as string;
    if (part === ".") continue;
    if (part === "..") {
      stack.pop();
      continue;
    }
    const candidate = `${prefix}${[...stack, part].join(sep)}`;
    const st = statCandidateOrNull(candidate);
    if (st?.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        throw new Error(`Too many symlink levels resolving ${rawPath}`);
      }
      prefix = expandSymlinkTarget(candidate, rootPrefix, prefix, stack, queue);
      continue;
    }
    stack.push(part);
  }
  return `${prefix}${stack.join(sep)}`;
}

/**
 * Verify that `rawPath` resolves to an existing directory contained within `repoRoot`
 * with no symlinks escaping outside `realpathSync(repoRoot)`.
 */
export function assertContainedDirectory(repoRoot: string, rawPath: string): string {
  const realRoot = realpathSync(repoRoot);
  const lexical = resolveRealPathLexical(realRoot, rawPath);
  if (!isPathInsideRoot(realRoot, lexical)) {
    throw new Error(`Directory escapes repository root: ${rawPath}`);
  }
  if (!lstatSync(lexical).isDirectory()) {
    throw new Error(`Expected directory: ${rawPath}`);
  }
  const realTarget = realpathSync(lexical);
  if (!isPathInsideRoot(realRoot, realTarget)) {
    throw new Error(`Directory escapes repository root: ${rawPath}`);
  }
  if (!lstatSync(realTarget).isDirectory()) {
    throw new Error(`Expected directory: ${rawPath}`);
  }
  return realTarget;
}

/**
 * Verify that `candidatePath` resolves to an existing regular file inside `repoRoot`.
 * Returns the resolved real path, or throws with a clear reason if it escapes or is not a file.
 */
export function assertContainedRegularFile(repoRoot: string, candidatePath: string): string {
  if (candidatePath.includes("\0")) {
    throw new Error("Invalid path containing null byte");
  }
  const realRoot = realpathSync(repoRoot);
  const realTarget = realpathSync(candidatePath);
  if (!isPathInsideRoot(realRoot, realTarget)) {
    throw new Error(`Path escapes repository root: ${candidatePath}`);
  }
  const st = statSync(realTarget);
  if (!st.isFile()) {
    throw new Error(`Expected regular file: ${candidatePath}`);
  }
  return realTarget;
}

function readBoundedFd(
  fd: number,
  st: ReturnType<typeof fstatSync>,
  label: string,
  maxBytes: number,
  options: { truncate?: boolean },
): string {
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError(`Invalid maxBytes limit: ${maxBytes}`);
  }
  if (!st.isFile()) {
    throw new Error(`Not a regular file: ${label}`);
  }
  if (!options.truncate && st.size > maxBytes) {
    throw new Error(`File exceeds ${maxBytes} byte limit: ${label}`);
  }
  const readCap = options.truncate ? maxBytes : maxBytes + 1;
  if (readCap === 0) return "";
  const chunks: Buffer[] = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(Math.min(64 * 1024, readCap));
  while (total < readCap) {
    const toRead = Math.min(buf.length, readCap - total);
    const n = readSync(fd, buf, 0, toRead, null);
    if (n <= 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
    total += n;
  }
  if (!options.truncate && total > maxBytes) {
    throw new Error(`File exceeds ${maxBytes} byte limit: ${label}`);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * Safely read a regular file with a strict byte ceiling using O_NOFOLLOW | O_NONBLOCK +
 * fd-level `fstatSync` + `readSync` so `/dev/zero`, FIFOs, symlinks, or multi-GB files
 * never exhaust memory, follow swaps, or hang unboundedly.
 */
export function readBoundedFile(
  filePath: string,
  maxBytes = DEFAULT_MAX_TEXT_BYTES,
  options: { truncate?: boolean } = {},
): string {
  const fd = openSync(filePath, SAFE_OPEN_FLAGS);
  try {
    const st = fstatSync(fd);
    return readBoundedFd(fd, st, filePath, maxBytes, options);
  } finally {
    closeSync(fd);
  }
}

/**
 * Atomically check containment, open with O_NOFOLLOW | O_NONBLOCK, verify `fstatSync`
 * regular-file identity and `(dev, ino)` match against `realpathSync`, and read bounded bytes.
 */
export function readContainedRepoFile(
  repoRoot: string,
  rawPath: string,
  maxBytes = DEFAULT_MAX_TEXT_BYTES,
  options: { truncate?: boolean } = {},
): string {
  const realRoot = realpathSync(repoRoot);
  const resolved = resolveRealPathLexical(realRoot, rawPath);
  if (!isPathInsideRoot(realRoot, resolved)) {
    throw new Error(`Path escapes repository root: ${rawPath}`);
  }
  const fd = openSync(resolved, SAFE_OPEN_FLAGS);
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new Error(`Not a regular file: ${rawPath}`);
    }
    const verifiedReal = realpathSync(resolved);
    if (!isPathInsideRoot(realRoot, verifiedReal)) {
      throw new Error(`Path escapes repository root: ${rawPath}`);
    }
    const pathStat = lstatSync(verifiedReal);
    if (!pathStat.isFile() || pathStat.dev !== fdStat.dev || pathStat.ino !== fdStat.ino) {
      throw new Error(`File changed while opening: ${rawPath}`);
    }
    return readBoundedFd(fd, fdStat, rawPath, maxBytes, options);
  } finally {
    closeSync(fd);
  }
}

/**
 * Read a file only if it exists as a regular file contained within `repoRoot` and fits `maxBytes`.
 * Returns `null` if the file does not exist, escapes `repoRoot`, is not a regular file, or fails to read.
 */
export function tryReadContainedRepoFile(
  repoRoot: string,
  relOrAbsPath: string,
  maxBytes = DEFAULT_MAX_TEXT_BYTES,
  options: { truncate?: boolean } = {},
): string | null {
  try {
    return readContainedRepoFile(repoRoot, relOrAbsPath, maxBytes, options);
  } catch {
    return null;
  }
}
