import { afterEach, expect, test } from "vitest";
import { Db } from "../../src/database/db.js";
import type { Driver } from "../../src/database/drivers/driver.js";
import { clearScenarioDeadline, setScenarioDeadline } from "../../src/environment/deadline.js";

afterEach(clearScenarioDeadline);

/** How long a reset lets the driver wait for a lock. */
async function lockWait() {
  let given = 0;
  const driver = { listTables: async () => [], truncate: async (_: unknown, waitMs: number) => void (given = waitMs) } as unknown as Driver;
  await (await Db.connect(driver, "", { schemas: [], keep: [] })).reset();
  return given;
}

test("a reset waits for a lock until just before the scenario's timeout, and never more than a minute", async () => {
  expect(await lockWait()).toBe(60_000);
  // `slicetest session` is one scenario with a day's timeout: a held lock must not hang `session reset` for a day.
  setScenarioDeadline(Date.now(), 24 * 60 * 60 * 1000);
  expect(await lockWait()).toBe(60_000);
  setScenarioDeadline(Date.now(), 5000);
  const left = await lockWait();
  expect(left).toBeGreaterThan(4000);
  expect(left).toBeLessThanOrEqual(4700);
  // Already past it: still a moment, so a lock that is being released doesn't fail the reset.
  setScenarioDeadline(Date.now() - 10_000, 5000);
  expect(await lockWait()).toBe(100);
});
