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
