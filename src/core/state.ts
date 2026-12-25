// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { randomUUID } from "node:crypto";
import {
  constants,
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

export const DEFAULT_MAX_STATE_BYTES = 16 * 1024 * 1024;
const IGNORED_DIR_FSYNC_CODES = new Set(["EINVAL", "EBADF", "EISDIR", "ENOTSUP", "EOPNOTSUPP"]);
const STATE_OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export function checkStateDirectory(dir: string, create = false): boolean {
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory()) throw new Error("Unsafe Pulse state directory");
  return true;
}

function regularState(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1))
    throw new Error(`Unsafe Pulse state file: ${path}`);
  return stat;
}

function readStateFd(fd: number, path: string, maxBytes: number): string {
  const readCap = maxBytes + 1;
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
  if (total > maxBytes) {
    throw new Error(`Pulse state file exceeds ${maxBytes} byte limit: ${path}`);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function openStateForRead(path: string): number | null {
  try {
    return openSync(path, STATE_OPEN_FLAGS);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Flush parent directory metadata after atomic rename or unlink on POSIX filesystems. */
export function syncParentDir(filePath: string): void {
  if (process.platform === "win32") return;
  let dirFd: number;
  try {
    dirFd = openSync(dirname(filePath), constants.O_RDONLY);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && IGNORED_DIR_FSYNC_CODES.has(code)) return;
    throw error;
  }
  try {
    fsyncSync(dirFd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && IGNORED_DIR_FSYNC_CODES.has(code)) return;
    throw error;
  } finally {
    try {
      closeSync(dirFd);
    } catch {
      // Ignore close error on directory descriptor.
    }
  }
}

export function readState(path: string, maxBytes = DEFAULT_MAX_STATE_BYTES): string | null {
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError(`Invalid maxBytes limit: ${maxBytes}`);
  }
  if (!checkStateDirectory(dirname(path))) return null;
  const expected = regularState(path);
  if (!expected) return null;
  const fd = openStateForRead(path);
  if (fd === null) return null;
  try {
    const actual = fstatSync(fd);
    const unchanged =
      actual.isFile() &&
      actual.ino === expected.ino &&
      actual.dev === expected.dev &&
      actual.nlink === 1;
    if (!unchanged) throw new Error("Pulse state file changed while opening");
    if (actual.size > maxBytes) {
      throw new Error(`Pulse state file exceeds ${maxBytes} byte limit: ${path}`);
    }
    return readStateFd(fd, path, maxBytes);
  } finally {
    closeSync(fd);
  }
}

export function replaceState(path: string, content: string): void {
  if (!checkStateDirectory(dirname(path))) throw new Error("Pulse state directory missing");
  const temp = `${path}.${randomUUID()}`;
  const fd = openSync(temp, "wx", 0o600);
  let published = false;
  try {
    writeFileSync(fd, content);
    fsyncSync(fd);
    regularState(path);
    const stat = regularState(temp);
    if (!stat || stat.ino !== fstatSync(fd).ino)
      throw new Error("Pulse temporary state ownership lost");
    renameSync(temp, path);
    published = true;
    syncParentDir(path);
  } finally {
    try {
      if (!published) {
        const tempStat = regularState(temp);
        if (tempStat && tempStat.ino === fstatSync(fd).ino) unlinkSync(temp);
      }
    } catch {
      // Preserve the primary error instead of masking it during cleanup.
    }
    try {
      closeSync(fd);
    } catch {
      // Preserve the primary error during descriptor teardown.
    }
  }
}
