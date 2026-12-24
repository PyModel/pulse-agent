// SPDX-License-Identifier: MIT
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export const DEFAULT_MAX_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_SYMLINK_HOPS = 40;

/** True when `candidate` equals `root` or lies strictly beneath `root`. */
export function isPathInsideRoot(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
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
  const stack = isAbsolute(rawPath) ? [] : realRoot.split(sep).filter(Boolean);
  const queue = rawPath.split(sep).filter(Boolean);
  let hops = 0;

  while (queue.length > 0) {
    const part = queue.shift() as string;
    if (part === ".") continue;
    if (part === "..") {
      stack.pop();
      continue;
    }
    const candidate = `${sep}${[...stack, part].join(sep)}`;
    let st: ReturnType<typeof lstatSync> | null = null;
    try {
      st = lstatSync(candidate);
    } catch {
      st = null;
    }
    if (st?.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        throw new Error(`Too many symlink levels resolving ${rawPath}`);
      }
      const linkTarget = readlinkSync(candidate);
      const nextParts = linkTarget.split(sep).filter(Boolean);
      if (isAbsolute(linkTarget)) {
        stack.length = 0;
      }
      queue.unshift(...nextParts);
      continue;
    }
    stack.push(part);
  }
  return `${sep}${stack.join(sep)}`;
}

/**
 * Verify that `candidatePath` resolves to an existing regular file inside `repoRoot`.
 * Returns the resolved real path, or throws with a clear reason if it escapes or is not a file.
 */
export function assertContainedRegularFile(repoRoot: string, candidatePath: string): string {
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

/**
 * Safely read a regular file with a strict byte ceiling using fd-level `fstatSync` + `readSync`
 * so `/dev/zero`, FIFOs, or multi-GB files never exhaust memory or hang unboundedly.
 */
export function readBoundedFile(
  filePath: string,
  maxBytes = DEFAULT_MAX_TEXT_BYTES,
  options: { truncate?: boolean } = {},
): string {
  const fd = openSync(filePath, "r");
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Not a regular file: ${filePath}`);
    }
    if (!options.truncate && st.size > maxBytes) {
      throw new Error(`File exceeds ${maxBytes} byte limit: ${filePath}`);
    }
    const readCap = options.truncate ? maxBytes : maxBytes + 1;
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
      throw new Error(`File exceeds ${maxBytes} byte limit: ${filePath}`);
    }
    return Buffer.concat(chunks, total).toString("utf8");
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
    const target = isAbsolute(relOrAbsPath) ? relOrAbsPath : resolve(repoRoot, relOrAbsPath);
    const real = assertContainedRegularFile(repoRoot, target);
    return readBoundedFile(real, maxBytes, options);
  } catch {
    return null;
  }
}
