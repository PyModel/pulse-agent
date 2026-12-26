// SPDX-License-Identifier: MIT
// Shared CLI argument parsing, ANSI palette, and POSIX signal-abort helpers.

const STRICT_POSITIVE_INT_RE = /^\d+$/;
const STRICT_NON_NEGATIVE_NUM_RE = /^\d+(?:\.\d+)?$/;

export function parsePositiveInt(
  val: string,
  flag: string,
  makeError: (msg: string) => Error,
): number {
  const trimmed = val.trim();
  const n = STRICT_POSITIVE_INT_RE.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw makeError(`Expected ${flag} to be a positive integer`);
  }
  return n;
}

export function parseNonNegativeNumber(
  val: string,
  flag: string,
  makeError: (msg: string) => Error,
): number {
  const trimmed = val.trim();
  const n = STRICT_NON_NEGATIVE_NUM_RE.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isFinite(n) || n < 0) {
    throw makeError(`Expected ${flag} to be a non-negative number`);
  }
  return n;
}

export function collectRepeatable(val: string, prev: string[]): string[] {
  prev.push(val);
  return prev;
}

export const CLI_COLORS = {
  green: "52;211;153",
  red: "248;113;113",
  blue: "130;170;255",
  cyan: "122;162;247",
  purple: "199;146;234",
  orange: "251;191;36",
} as const;

export function makePalette(color: boolean) {
  return {
    fg: (rgb: string, text: string) => (color ? `\x1b[38;2;${rgb}m${text}\x1b[0m` : text),
    bold: (text: string) => (color ? `\x1b[1m${text}\x1b[22m` : text),
    dim: (text: string) => (color ? `\x1b[2m${text}\x1b[22m` : text),
  };
}

export type Palette = ReturnType<typeof makePalette>;

export function pad(s: string, n: number): string {
  return s.length >= n ? s.slice(0, n) : s + " ".repeat(n - s.length);
}

const SIGNAL_EXIT_CODES = [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const;

/** Bind SIGINT/SIGTERM/SIGHUP to an AbortController and return cleanup + exit code lookup. */
export function bindSignalAbort(
  controller: AbortController,
  onSignal?: (sig: (typeof SIGNAL_EXIT_CODES)[number][0], code: number) => void,
) {
  let signalCode: number | undefined;
  const removers = SIGNAL_EXIT_CODES.map(([sig, code]) => {
    const handler = () => {
      signalCode ??= code;
      onSignal?.(sig, code);
      controller.abort(new Error(sig));
    };
    process.on(sig, handler);
    return () => process.off(sig, handler);
  });
  return {
    getSignalCode: () => signalCode,
    unbind: () => {
      for (const remove of removers) remove();
    },
  };
}
