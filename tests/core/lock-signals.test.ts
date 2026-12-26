// SPDX-License-Identifier: MIT
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerRelease } from "../../src/core/lock-signals.js";

const LOCK_SIGNALS_URL = pathToFileURL(resolve("src/core/lock-signals.ts")).href;

describe("lock-signals (R44)", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "pulse-locksig-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("registers and removes all listeners cleanly on unregister", () => {
    const events = ["SIGINT", "SIGTERM", "SIGHUP", "exit"] as const;
    const counts = () => events.map((e) => process.listenerCount(e));
    const baseline = counts();

    const u1 = registerRelease(() => {});
    const u2 = registerRelease(() => {});
    expect(counts()).toEqual(baseline.map((n) => n + 1));

    u1();
    expect(counts()).toEqual(baseline.map((n) => n + 1));
    u2();
    expect(counts()).toEqual(baseline);
    // Idempotent second call
    u2();
    expect(counts()).toEqual(baseline);
  });

  it("does NOT call process.exit when another signal listener exists, allowing async teardown", () => {
    const marker = join(tmp, "teardown.log");
    const script = `
      import { appendFileSync } from "node:fs";
      import { registerRelease } from ${JSON.stringify(LOCK_SIGNALS_URL)};
      const marker = ${JSON.stringify(marker)};
      process.on("SIGTERM", () => {
        appendFileSync(marker, "host-handler-start\\n");
        setTimeout(() => {
          appendFileSync(marker, "host-async-flush\\n");
          process.exit(42);
        }, 30);
      });
      registerRelease(() => {
        appendFileSync(marker, "lock-released\\n");
      });
      process.kill(process.pid, "SIGTERM");
      setTimeout(() => process.exit(99), 2000);
    `;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 5000,
    });
    expect(res.status).toBe(42);
    const log = readFileSync(marker, "utf8");
    expect(log).toContain("lock-released");
    expect(log).toContain("host-handler-start");
    expect(log).toContain("host-async-flush");
  });

  it("releases locks and re-raises signal when no other listener is registered", () => {
    const marker = join(tmp, "solo.log");
    const script = `
      import { appendFileSync } from "node:fs";
      import { registerRelease } from ${JSON.stringify(LOCK_SIGNALS_URL)};
      const marker = ${JSON.stringify(marker)};
      registerRelease(() => {
        appendFileSync(marker, "solo-lock-released\\n");
      });
      process.kill(process.pid, "SIGTERM");
      setTimeout(() => process.exit(99), 2000);
    `;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 5000,
    });
    expect(res.signal === "SIGTERM" || res.status === 143).toBe(true);
    expect(readFileSync(marker, "utf8")).toBe("solo-lock-released\n");
  });
});
