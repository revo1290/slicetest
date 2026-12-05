import { expect, test } from "vitest";
import { editDistance } from "../../src/util/edit-distance.js";
import { sleep } from "../../src/util/sleep.js";

test("editDistance counts single-letter insertions, deletions and substitutions", () => {
  expect(editDistance("", "")).toBe(0);
  expect(editDistance("servers", "servers")).toBe(0);
  expect(editDistance("", "abc")).toBe(3);
  expect(editDistance("abc", "")).toBe(3);
  expect(editDistance("kitten", "sitting")).toBe(3);
  expect(editDistance("migrate", "migrations")).toBe(4);
  expect(editDistance("Charge", "charge")).toBe(1);
});

test("sleep resolves after the time given, not before", async () => {
  const start = performance.now();
  await sleep(40);
  expect(performance.now() - start).toBeGreaterThanOrEqual(35);
  await expect(sleep(0)).resolves.toBeUndefined();
});
