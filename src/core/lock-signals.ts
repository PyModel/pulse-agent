// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
const releasers = new Set<() => void>();
const handlers = {
  SIGINT: () => process.exit(130),
  SIGTERM: () => process.exit(143),
  SIGHUP: () => process.exit(129),
};

function runAll(): void {
  for (const release of releasers) {
    try {
      release();
    } catch (err) {
      console.error("Pulse lock release failed:", err);
      process.exitCode ||= 1;
    }
  }
}

export function registerRelease(fn: () => void): () => void {
  if (!releasers.size) {
    process.on("exit", runAll);
    for (const [name, handler] of Object.entries(handlers)) process.on(name, handler);
  }
  releasers.add(fn);
  return () => {
    if (!releasers.delete(fn) || releasers.size) return;
    process.off("exit", runAll);
    for (const [name, handler] of Object.entries(handlers)) process.off(name, handler);
  };
}
