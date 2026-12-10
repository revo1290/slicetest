import { expect, test } from "vitest";
import { isStaleRunDatabase } from "../../src/database/provision.js";

const now = Date.UTC(2026, 11, 10);
const run = (started: number) => `slicetest_r${started.toString(36)}_a1b2c3`;
const day = 24 * 60 * 60 * 1000;

test("a run's template and worker databases are stale a day after the run started", () => {
  expect(isStaleRunDatabase(`${run(now - day - 1)}_template`, now)).toBe(true);
  expect(isStaleRunDatabase(`${run(now - day - 1)}_w3`, now)).toBe(true);
  expect(isStaleRunDatabase(`${run(now - day + 60_000)}_template`, now)).toBe(false);
  expect(isStaleRunDatabase(`${run(now)}_w12345`, now)).toBe(false);
});

test("a database that only starts with the run prefix is never dropped", () => {
  for (const name of ["slicetest_reset_6988", "slicetest_reports", "slicetest_r", "slicetest_rabc", `${run(now - 2 * day)}`, `${run(now - 2 * day)}_backup`, `${run(now - 2 * day)}_w3_old`, "slicetest_tpl_abc"]) {
    expect(isStaleRunDatabase(name, now), name).toBe(false);
  }
});
