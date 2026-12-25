import { expect, test } from "vitest";
import { checkScenario } from "../../src/mutation/check.js";
import type { Fault, Observation } from "../../src/mutation/faults.js";
import type { Probe } from "../../src/mutation/probe.js";
import { Redactor } from "../../src/reporting/redact.js";
import type { Change } from "../../src/mutation/values.js";

const seen: Observation = {
  responses: [{ endpoint: "GET /a", status: 200, text: "…", json: { title: "Tea", token: "abc" } }],
  writes: [],
  calls: [{ stub: "slack", endpoint: "POST /hook", reads: false }],
};

/** A scenario whose outcome depends on the bug in place, and what the check did to it. */
function trial(outcome: (fault: Fault | undefined, how: Change, state: { dirty: boolean }) => { error?: unknown; hung?: boolean; dirty?: boolean; unapplied?: boolean }) {
  const log: string[] = [];
  const state = { dirty: false };
  let current: { fault?: Fault; how: Change } = { how: "another" };
  let applied = false;
  const probe = {
    again: (fault?: Fault, how: Change = "another") => ((current = { fault, how }), (applied = false)),
    off: () => log.push("off"),
    seen: () => seen,
    get applied() {
      return applied;
    },
  } as unknown as Probe;
  const known = new Set<string>();
  const run = () =>
    checkScenario({
      scenario: { file: "a.test.ts", name: "a" }, probe, seen, known,
      redactor: Redactor.from(undefined),
      restart: async () => {
        log.push("restart");
        state.dirty = false;
      },
      attempt: async () => {
        const { fault, how } = current;
        log.push(fault ? `${fault.id}${how === "missing" ? " (missing)" : ""}` : "clean");
        const { dirty, unapplied, ...result } = outcome(fault, how, state);
        applied = !!fault && !unapplied;
        if (dirty) state.dirty = true;
        return result;
      },
    });
  return { run, log, known };
}

const FAILED = { error: new Error("noticed") };

test("a bug the scenario fails on is caught, and one it passes with isn't", async () => {
  const t = trial((f) => (f?.kind === "status" || f?.kind === "uncalled" ? FAILED : {}));
  const { results, stopped } = await t.run();
  expect(results.map((r) => [r.fault.id, r.caught, r.unmissed])).toEqual([
    ["GET /a → 200|status", true, undefined],
    ['GET /a → 200|field|["title"]', false, true],
    ['GET /a → 200|field|["token"]', false, true],
    ["slack: POST /hook|uncalled", true, undefined],
    ["slack: POST /hook|twice", false, undefined],
  ]);
  expect(stopped).toBeUndefined();
  expect([...t.known]).toEqual(["GET /a → 200|status", "slack: POST /hook|uncalled"]);
  expect(t.log.at(-1)).toBe("off");
});

test("a bug whose run leaves the app's memory dirty is caught when a fresh app fails on it too", async () => {
  const t = trial((f, _, state) => {
    if (state.dirty) return FAILED;
    return f?.kind === "status" ? { ...FAILED, dirty: true } : {};
  });
  const { results } = await t.run();
  expect(results.filter((r) => r.caught).map((r) => r.fault.kind)).toEqual(["status"]);
  expect(t.log.slice(0, 8)).toEqual(["clean", "GET /a → 200|status", "clean", "restart", "GET /a → 200|status", "clean", "restart", "clean"]);
});

test("a run that fails because the app's memory ran out of something doesn't count as the bug being noticed", async () => {
  // A rate limit of three requests: the fourth run since the last start fails, whatever the bug.
  let used = 0;
  const t = trial((_, __, state) => {
    if (!state.dirty) used = 0;
    state.dirty = true;
    return ++used > 3 ? FAILED : {};
  });
  const { results, stopped } = await t.run();
  expect(results.map((r) => [r.fault.kind, r.caught, r.unmissed])).toEqual([
    ["status", false, undefined],
    ["field", false, true],
    ["field", false, true],
    ["uncalled", false, undefined],
    ["twice", false, undefined],
  ]);
  expect(stopped).toBeUndefined();
  expect(t.known.size).toBe(0);
});

test("nor is what a run without a field leaves there, when another value of it went unnoticed", async () => {
  const t = trial((f, how, state) => {
    if (state.dirty) return FAILED;
    return f?.kind === "field" && how === "missing" ? { ...FAILED, dirty: true } : {};
  });
  const { results } = await t.run();
  expect(results.map((r) => [r.fault.kind, r.caught, r.unmissed])).toEqual([
    ["status", false, undefined],
    ["field", false, false],
    ["field", false, false],
    ["uncalled", false, undefined],
    ["twice", false, undefined],
  ]);
});

test("a scenario that hangs when run again leaves no requests behind for the next one", async () => {
  const t = trial(() => ({ error: new Error("timed out"), hung: true }));
  expect((await t.run()).stopped).toMatch(/^it failed when run a second time/);
  expect(t.log).toEqual(["clean", "restart", "off"]);
});

test("a scenario that no longer passes even with the app restarted is given up on", async () => {
  let broken = false;
  const t = trial((f) => {
    if (f) broken = true;
    return broken ? FAILED : {};
  });
  const { results, stopped } = await t.run();
  // Nor is the bug it was on: anything could have failed that run.
  expect(results).toEqual([]);
  expect(t.known.size).toBe(0);
  expect(stopped).toMatch(/^it stopped passing after "GET \/a → 200\|status", with the app restarted too, so 5 of its bugs weren't judged: noticed$/);
});

test("the reason a scenario wasn't judged keeps its secrets, and reads an expect.soft failure", async () => {
  const soft = Object.assign(Object.create(null), { message: "expected { password: 'hunter2' } to be nothing" });
  const { stopped } = await trial(() => ({ error: soft })).run();
  expect(stopped).toBe("it failed when run a second time with nothing changed: expected { password: '[redacted]' } to be nothing");
});

test("a scenario that fails with nothing changed is not judged", async () => {
  const t = trial(() => FAILED);
  expect(await t.run()).toMatchObject({ results: [], stopped: "it failed when run a second time with nothing changed: noticed" });
});

test("a bug that didn't take place counts neither way", async () => {
  const t = trial((f) => (f?.kind === "twice" ? { ...FAILED, unapplied: true } : {}));
  expect((await t.run()).results.map((r) => r.fault.kind)).toEqual(["status", "field", "field", "uncalled"]);
});

test("a run that hangs is a bug noticed, and the last one tried, as its requests may still be going", async () => {
  const t = trial((f) => (f?.kind === "field" ? { error: new Error("timed out"), hung: true } : {}));
  const { results, stopped } = await t.run();
  expect(results.map((r) => r.caught)).toEqual([false, true]);
  expect(stopped).toMatch(/so 3 of its bugs weren't tried/);
  expect(t.log.slice(-2)).toEqual(["restart", "off"]);
});

test("a bug another scenario caught isn't tried again", async () => {
  const t = trial(() => ({}));
  t.known.add("GET /a → 200|status");
  expect((await t.run()).results.map((r) => r.fault.kind)).not.toContain("status");
});

test("a value the redactor hides stays out of the result", async () => {
  const [title, token] = (await trial(() => ({})).run()).results.filter((r) => r.fault.kind === "field");
  expect(title!.fault).toMatchObject({ sample: "Tea" });
  expect(token!.fault).not.toHaveProperty("sample");
});
