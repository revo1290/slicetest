import { beforeAll, expect, test } from "vitest";
import { runFailingFixture } from "../support/run-fixture.js";

let output = "";
let work = "";
let unanswered = "";
let hung = "";

beforeAll(async () => {
  output = await runFailingFixture("diagnostics");
  const first = output.indexOf("--- slicetest ---");
  const second = output.indexOf("--- slicetest ---", first + 1);
  work = output.slice(first, second);
  unanswered = output.slice(second, output.indexOf("-----------------", second));
  const third = output.indexOf("--- slicetest ---", second + 1);
  hung = output.slice(third, output.indexOf("-----------------", third));
}, 120_000);

test("a scenario that fails lists what it did in order: stub replies that threw, requests, stub calls, database changes", () => {
  const order = ["stub replies that threw:", "requests to the app:", "stub calls during this scenario:", "database changes during this scenario:"];
  const at = order.map((heading) => work.indexOf(heading));
  expect(at.every((i) => i >= 0)).toBe(true);
  expect(at).toEqual([...at].sort((a, b) => a - b));
});

test("a stub reply that threw is named with the stub, the call and where it threw", () => {
  expect(work).toMatch(/stub replies that threw:\n {2}pay: POST \/charge: pay stub exploded\n {4}at .*diagnostics\.scenario\.ts:\d+:\d+/);
  expect(work).toContain("  pay: POST /charge → no answer");
});

test("database changes show each table's inserted rows", () => {
  expect(work).toContain('database changes during this scenario:\n  jobs: 2 inserted\n    + {"id":1,"name":"nightly"}\n    + {"id":2,"name":"nightly"}');
});

test("a host no stub intercepts is listed as sent to the real host", () => {
  expect(work).toMatch(/outbound calls to hosts no stub intercepts \(sent to the real host; add them to a stub's `hosts` to answer them\):\n {2}api\.elsewhere\.invalid/);
});

test("the SQL the app ran is counted by shape, most frequent first", () => {
  expect(work).toContain("SQL the app ran during this scenario (2 statements, most frequent first):\n  ×2 INSERT INTO jobs (name) VALUES (?)");
});

test("the app's and each service's output is kept to the scenario", () => {
  expect(work).toContain("app output during this scenario:\ndiag: working\n");
  expect(work).toContain("service sidecar output during this scenario:\nsidecar: handled ping\n");
  expect(unanswered).toContain("service sidecar output during this scenario: (none)");
});

test("a request nobody answered says the app exited and shows what it printed before the scenario", () => {
  expect(unanswered).toMatch(/^--- slicetest ---\nthe app exited \(code 4, signal null\); it will be restarted for the next scenario\n/);
  expect(unanswered).toMatch(/GET \/crash → failed \(\d+ms\) {2}.*fetch failed/);
  expect(unanswered).toMatch(/app output before this scenario \(a request got no answer; the last lines it printed earlier\):\n(.*\n)*fixture ready\n/);
  expect(unanswered).toContain("app output during this scenario:\ndiag: about to crash");
  expect(unanswered).toContain("database changes during this scenario: (none)");
  expect(unanswered).toContain("SQL the app ran during this scenario: (none)");
});

test("a scenario that did not crash has no exit line and no earlier-output section", () => {
  expect(work).not.toContain("the app exited");
  expect(work).not.toContain("app output before this scenario");
});

test("a scenario that timed out names the request still waiting for an answer", () => {
  expect(hung).toMatch(/requests to the app:\n {2}GET \/hang → no answer yet \(\d+ms\)/);
  expect(hung).toContain("app output during this scenario:\ndiag: waiting on a provider that never answers");
});
