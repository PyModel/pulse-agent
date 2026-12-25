// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
type SignalName = "SIGINT" | "SIGTERM" | "SIGHUP";

const SIGNAL_EXIT_CODES: Record<SignalName, number> = {
  SIGINT: 130,
  SIGTERM: 143,
  SIGHUP: 129,
};

const releasers = new Set<() => void>();
let attached = false;

const handlers: Record<SignalName, () => void> = {
  SIGINT: () => handleSignal("SIGINT"),
  SIGTERM: () => handleSignal("SIGTERM"),
  SIGHUP: () => handleSignal("SIGHUP"),
};

function attachAll(): void {
  if (attached) return;
  attached = true;
  process.on("exit", runAll);
  for (const [name, handler] of Object.entries(handlers)) {
    process.on(name, handler);
  }
}

function detachAll(): void {
  if (!attached) return;
  attached = false;
  process.off("exit", runAll);
  for (const [name, handler] of Object.entries(handlers)) {
    process.off(name, handler);
  }
}

function runAll(): void {
  const snapshot = [...releasers];
  releasers.clear();
  detachAll();
  for (const release of snapshot) {
    try {
      release();
    } catch (err) {
      console.error("Pulse lock release failed:", err);
      process.exitCode ||= 1;
    }
  }
}

function handleSignal(sig: SignalName): void {
  const hasOtherListeners = process.listeners(sig).some((listener) => listener !== handlers[sig]);
  runAll();
  if (hasOtherListeners) return;
  try {
    process.kill(process.pid, sig);
  } catch {
    process.exit(SIGNAL_EXIT_CODES[sig]);
  }
}

export function registerRelease(fn: () => void): () => void {
  if (!releasers.size) attachAll();
  releasers.add(fn);
  return () => {
    if (!releasers.delete(fn) || releasers.size) return;
    detachAll();
  };
}
