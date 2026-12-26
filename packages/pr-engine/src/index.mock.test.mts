import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EXIT } from "./exit-codes.mts";

const { mockMain } = vi.hoisted(() => ({ mockMain: vi.fn() }));

const { mockAppendEntry } = vi.hoisted(() => ({ mockAppendEntry: vi.fn() }));

vi.mock("./cli-parser.mts", () => ({ main: mockMain }));
vi.mock("./log/log-file.mts", () => ({ appendEntry: mockAppendEntry }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let stderrSpy: any;

beforeEach(() => {
  vi.resetModules();
  mockMain.mockReset();
  stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  process.exitCode = undefined;
  stderrSpy.mockRestore();
});

async function loadIndex() {
  const { runEngineCli } = await import("./index.mts");
  await runEngineCli(["--help"]);
  expect(mockMain).toHaveBeenCalledWith([process.execPath, "pulse engine", "--help"]);
}

describe("index — error exit", () => {
  it("writes 'pulse engine error: <message>' to stderr and exits EX_SOFTWARE when main rejects with Error", async () => {
    mockMain.mockRejectedValueOnce(new Error("something broke"));
    await loadIndex();
    expect(stderrSpy).toHaveBeenCalledWith("pulse engine error: something broke\n");
    expect(process.exitCode).toBe(EXIT.SOFTWARE);
  });

  it("writes the stack to the debug log without printing it", async () => {
    const err = new TypeError("Cannot read properties of null (reading 'id')");
    mockMain.mockRejectedValueOnce(err);
    await loadIndex();
    expect(mockAppendEntry).toHaveBeenCalledWith(expect.stringContaining(String(err.stack)));
    expect(mockAppendEntry.mock.calls[0]![0]).toMatch(/^## Unhandled error\n\n```\nTypeError:/);
    expect(stderrSpy).toHaveBeenCalledWith(
      "pulse engine error: Cannot read properties of null (reading 'id')\n",
    );
  });

  it("stringifies non-Error rejections", async () => {
    mockMain.mockRejectedValueOnce("not an error object");
    await loadIndex();
    expect(stderrSpy).toHaveBeenCalledWith("pulse engine error: not an error object\n");
    expect(process.exitCode).toBe(EXIT.SOFTWARE);
  });

  it("appends cause when err.cause is set", async () => {
    const err = new Error("fetch failed");
    err.cause = new Error("getaddrinfo ENOTFOUND api.github.com");
    mockMain.mockRejectedValueOnce(err);
    await loadIndex();
    const written = stderrSpy.mock.calls[0][0] as string;
    expect(written).toMatch(
      /^pulse engine error: fetch failed \(cause: Error: getaddrinfo ENOTFOUND api\.github\.com/,
    );
    expect(written).toMatch(/\)\n$/);
    expect(process.exitCode).toBe(EXIT.SOFTWARE);
  });

  it("formats non-Error causes", async () => {
    const err = new Error("outer");
    err.cause = "plain cause";
    mockMain.mockRejectedValueOnce(err);
    await loadIndex();
    expect(stderrSpy.mock.calls[0][0]).toBe("pulse engine error: outer (cause: plain cause)\n");
    expect(process.exitCode).toBe(EXIT.SOFTWARE);
  });

  it("falls back to the cause message when an Error has no stack", async () => {
    const cause = new Error("stackless cause");
    cause.stack = undefined;
    const err = new Error("outer");
    err.cause = cause;
    mockMain.mockRejectedValueOnce(err);
    await loadIndex();
    expect(stderrSpy.mock.calls[0][0]).toContain("(cause: stackless cause)");
    expect(process.exitCode).toBe(EXIT.SOFTWARE);
  });

  it("does not recurse infinitely for circular cause chains", async () => {
    const err = new Error("outer");
    err.cause = err;
    mockMain.mockRejectedValueOnce(err);
    await loadIndex();
    const written = stderrSpy.mock.calls[0][0] as string;
    expect(written).toContain("[circular or deep cause chain]");
    expect(process.exitCode).toBe(EXIT.SOFTWARE);
  });

  it("truncates deeply nested cause chains at max depth", async () => {
    let cause: Error = new Error("deepest");
    for (let i = 0; i < 7; i++) {
      const next = new Error(`level ${i}`);
      next.cause = cause;
      cause = next;
    }
    mockMain.mockRejectedValueOnce(cause);
    await loadIndex();
    const written = stderrSpy.mock.calls[0][0] as string;
    expect(written).toContain("[circular or deep cause chain]");
    expect(process.exitCode).toBe(EXIT.SOFTWARE);
  });
});
