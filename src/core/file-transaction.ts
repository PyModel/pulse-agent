// SPDX-License-Identifier: MIT
// All-or-nothing replacement of working files that Pulse does not own.
import { hash } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join, relative, sep } from "node:path";

/** A path as Git sees it: kind, executable bit, and exact content. Git has no entry for a directory. */
export type Fingerprint = string;
export const MISSING: Fingerprint = "missing";
const FILE_PREFIX = "file:";

export interface FileChange {
  /** Path relative to the root, without `.`, `..`, or symlinked parents. */
  path: string;
  /** Absolute path that holds the new content. Unused for a deletion. */
  source: string;
  before: Fingerprint;
  after: Fingerprint;
}

export function lstatOrNull(path: string): fs.Stats | null {
  try {
    return fs.lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

export function fingerprint(path: string): Fingerprint {
  const stat = lstatOrNull(path);
  if (!stat || stat.isDirectory()) return MISSING;
  if (stat.isSymbolicLink()) return `symlink:${fs.readlinkSync(path)}`;
  if (!stat.isFile()) return "special";
  const kind = stat.mode & 0o111 ? "executable" : "regular";
  return `${FILE_PREFIX}${kind}:${hash("sha256", fs.readFileSync(path))}`;
}

export const isFileFingerprint = (value: Fingerprint) => value.startsWith(FILE_PREFIX);

/** Remove `dir` and its parents while they are empty, stopping before `stop`. */
function pruneEmptyDirs(dir: string, stop: string): void {
  for (let cur = dir; cur !== stop && cur.startsWith(stop + sep); cur = dirname(cur)) {
    try {
      fs.rmdirSync(cur);
    } catch {
      return;
    }
  }
}

function stageContent(change: FileChange, target: string, staged: string): void {
  fs.copyFileSync(change.source, staged, fs.constants.COPYFILE_EXCL);
  if (fingerprint(staged) !== change.after) {
    throw new Error(`Source changed while copying: ${change.path}`);
  }
  // Keep the owner's permissions unless the edit itself changed the executable bit.
  const current = lstatOrNull(target);
  const executable = change.after.startsWith(`${FILE_PREFIX}executable:`);
  if (current?.isFile() && Boolean(current.mode & 0o111) === executable) {
    fs.chmodSync(staged, current.mode & 0o7777);
  }
}

/** Keep the original reachable at `backup`. A hard link leaves no moment without `target`. */
function backUp(target: string, backup: string, before: Fingerprint): void {
  if (isFileFingerprint(before)) {
    try {
      fs.linkSync(target, backup);
      return;
    } catch {
      // Not every filesystem supports hard links.
    }
  }
  fs.renameSync(target, backup);
}

/**
 * Apply every change under `root`, or none of them.
 *
 * New content is staged on the same filesystem first, so landing it only renames complete files.
 * The function is synchronous: no signal handler or timer can interrupt it halfway. A target that
 * no longer matches `before` fails the whole transaction, and any failure restores the originals.
 */
export function applyFileChanges(root: string, changes: readonly FileChange[]): void {
  if (!changes.length) return;
  const scratch = fs.mkdtempSync(join(root, ".pulse-apply-"));
  const undo: Array<() => void> = [];
  let recoverable = true;
  try {
    const plan = changes.map((change, i) => ({
      change,
      target: join(root, change.path),
      staged: join(scratch, `${i}.new`),
      backup: join(scratch, `${i}.old`),
    }));
    for (const { change, target, staged } of plan) {
      if (change.after !== MISSING) stageContent(change, target, staged);
    }
    for (const { change, target } of plan) {
      if (fingerprint(target) !== change.before) {
        throw new Error(`File changed concurrently: ${change.path}`);
      }
    }
    // Deletions go first so that files and directories can take each other's place. A rename never
    // replaces a directory, so one that still holds other files fails the transaction instead.
    for (const { change, target, backup } of plan) {
      if (change.after !== MISSING || change.before === MISSING) continue;
      fs.renameSync(target, backup);
      undo.push(() => {
        fs.mkdirSync(dirname(target), { recursive: true });
        fs.renameSync(backup, target);
      });
      pruneEmptyDirs(dirname(target), root);
    }
    for (const { change, target, staged, backup } of plan) {
      if (change.after === MISSING) continue;
      if (change.before === MISSING) {
        const created = fs.mkdirSync(dirname(target), { recursive: true });
        if (created) undo.push(() => pruneEmptyDirs(dirname(target), dirname(created)));
        fs.renameSync(staged, target);
        undo.push(() => fs.unlinkSync(target));
      } else {
        backUp(target, backup, change.before);
        undo.push(() => {
          // The original never moved if only its replacement failed to land.
          if (fingerprint(target) !== change.before) fs.renameSync(backup, target);
        });
        fs.renameSync(staged, target);
      }
    }
  } catch (error) {
    const failures: unknown[] = [];
    for (const step of undo.reverse()) {
      try {
        step();
      } catch (failure) {
        failures.push(failure);
      }
    }
    if (!failures.length) throw error;
    recoverable = false;
    throw new AggregateError(
      [error, ...failures],
      `Could not restore every file. Originals are kept in ${relative(root, scratch)}: ${String(error)}`,
    );
  } finally {
    if (recoverable) fs.rmSync(scratch, { recursive: true, force: true });
  }
}
