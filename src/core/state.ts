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
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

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

export function readState(path: string): string | null {
  if (!checkStateDirectory(dirname(path))) return null;
  const expected = regularState(path);
  if (!expected) return null;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = fstatSync(fd);
    if (actual.ino !== expected.ino || actual.dev !== expected.dev || actual.nlink !== 1)
      throw new Error("Pulse state file changed while opening");
    return readFileSync(fd, "utf8");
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
  } finally {
    try {
      if (!published && regularState(temp)?.ino === fstatSync(fd).ino) unlinkSync(temp);
    } finally {
      closeSync(fd);
    }
  }
}
