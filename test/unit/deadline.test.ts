import { afterEach, expect, test, vi } from "vitest";
import { clearScenarioDeadline, setScenarioDeadline, waitBudget } from "../../src/environment/deadline.js";

afterEach(() => {
  clearScenarioDeadline();
  vi.useRealTimers();
});

test("a wait is as long as asked when no scenario timeout is running", () => {
  expect(waitBudget(5000)).toEqual({ ms: 5000, note: "" });
});

test("a wait that ends before the scenario's timeout is left alone", () => {
  vi.useFakeTimers({ now: 1_000 });
  setScenarioDeadline(1_000, 10_000);
  expect(waitBudget(5000)).toEqual({ ms: 5000, note: "" });
});

test("a wait that would outlast the scenario's timeout is cut short of it and says why", () => {
  vi.useFakeTimers({ now: 1_000 });
  setScenarioDeadline(1_000, 2_000);
  const { ms, note } = waitBudget(5000);
  expect(ms).toBe(1_700);
  expect(note).toContain("timeout of 2000ms");
  expect(note).toContain("timeout:");
});

test("the budget never goes below zero once the timeout is nearly up", () => {
  vi.useFakeTimers({ now: 1_000 });
  setScenarioDeadline(1_000, 2_000);
  vi.setSystemTime(2_900);
  expect(waitBudget(50).ms).toBe(0);
});

test("a scenario without a timeout clears the previous scenario's deadline", () => {
  setScenarioDeadline(Date.now(), 100);
  setScenarioDeadline(Date.now(), undefined);
  expect(waitBudget(5000)).toEqual({ ms: 5000, note: "" });
});
