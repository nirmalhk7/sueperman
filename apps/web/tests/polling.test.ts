import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../lib/api";
import { startPolling } from "../lib/polling";

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test("polling retries a transient result read after the run loads", async () => {
  let reads = 0;
  let clears = 0;
  const errors: string[] = [];
  const stop = startPolling({
    async read(_active, markLoaded) {
      reads++;
      markLoaded();
      if (reads === 1) throw new ApiError("temporary", {}, 503);
      return false;
    },
    clearError: () => { clears++; },
    reportError: error => errors.push((error as Error).message),
    timeout: () => assert.fail("unexpected timeout"),
  });
  try {
    await pause(1000);
    assert.equal(reads, 2);
    assert.deepEqual(errors, ["temporary"]);
    assert.equal(clears, 1);
  } finally { stop(); }
});

test("cancelled polling ignores a late completion", async () => {
  let finish!: (ongoing: boolean) => void;
  let updates = 0;
  const stop = startPolling({
    read: () => new Promise(resolve => { finish = resolve; }),
    clearError: () => { updates++; },
    reportError: () => { updates++; },
    timeout: () => { updates++; },
  });
  stop();
  finish(true);
  await pause(0);
  assert.equal(updates, 0);
});

test("the polling deadline also covers a pending read and ignores its late result", async context => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let finish!: () => void;
  const updates: string[] = [];
  const stop = startPolling({
    async read(isActive) {
      await new Promise<void>(resolve => { finish = resolve; });
      if (isActive()) updates.push("late result");
      return false;
    },
    clearError: () => updates.push("clear"),
    reportError: () => updates.push("error"),
    timeout: () => updates.push("timeout"),
  });
  context.mock.timers.tick(95000);
  finish();
  await Promise.resolve();
  await Promise.resolve();
  stop();
  assert.deepEqual(updates, ["timeout"]);
});

for (const [status, attempts] of [[404, 1], [503, 3]] as const) {
  test(`initial HTTP ${status} stops after ${attempts} attempts without a later timeout`, async context => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    let reads = 0;
    const stop = startPolling({
      async read() {
        reads++;
        throw new ApiError("Unavailable", {}, status);
      },
      clearError: () => assert.fail("unexpected success"),
      reportError: error => assert.ok(error instanceof ApiError),
      timeout: () => assert.fail("unexpected timeout"),
    });
    for (let i = 0; i < 4; i++) {
      await Promise.resolve();
      context.mock.timers.tick(800);
    }
    context.mock.timers.tick(95000);
    stop();
    assert.equal(reads, attempts);
  });
}
