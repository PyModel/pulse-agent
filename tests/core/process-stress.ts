// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { runProcess } from "../../src/core/executor.js";

async function cancelTree() {
  const controller = new AbortController();
  const result = await runProcess("sh", ["-c", "sleep 10 & echo $$ $!; wait"], {
    cwd: process.cwd(),
    timeoutMs: 5000,
    signal: controller.signal,
    onStdout(chunk) {
      if (chunk.includes("\n")) controller.abort();
    },
  });
  assert.equal(result.cancelled, true);
  const ids = result.stdout.trim().split(" ").map(Number);
  assert.equal(ids.length, 2);
  for (const id of ids) {
    assert.ok(id > 1);
    const deadline = performance.now() + 1000;
    for (;;) {
      try {
        process.kill(id, 0);
      } catch (e) {
        assert.equal((e as NodeJS.ErrnoException).code, "ESRCH");
        break;
      }
      assert.ok(performance.now() < deadline, "process still active after cancellation");
      await new Promise((r) => setTimeout(r, 5));
    }
  }
}
const start = performance.now();
for (let batch = 0; batch < 250; batch++)
  await Promise.all(Array.from({ length: 4 }, () => cancelTree()));
console.log(
  JSON.stringify({
    cancelledTrees: 1000,
    terminatedPids: 2000,
    elapsedMs: performance.now() - start,
    peakRss: process.resourceUsage().maxRSS,
  }),
);
