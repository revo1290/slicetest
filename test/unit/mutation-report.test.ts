import { expect, test } from "vitest";
import type { FaultResult, ScenarioCheck } from "../../src/mutation/check.js";
import type { Fault } from "../../src/mutation/faults.js";
import { belowScore, formatMutation, summarize } from "../../src/mutation/report.js";

const answered = { at: "POST /polls → 201", endpoint: "POST /polls", status: 201 };
const called = { at: "slack: POST /hook", stub: "slack", endpoint: "POST /hook" };
const missed = (fault: Omit<Extract<Fault, { kind: "row" }>, "id"> | Record<string, unknown>, rest: Partial<FaultResult> = {}) => ({ fault: { id: JSON.stringify(fault), ...fault } as Fault, caught: false, ...rest });
const check = (results: FaultResult[], rest: Partial<ScenarioCheck> = {}): ScenarioCheck => ({ file: "/repo/scenarios/polls.scenario.yaml", name: "creates a poll", results, runs: 1, ...rest });
const text = (...checks: ScenarioCheck[]) => formatMutation(summarize(checks), "/repo").text;

test("a bug is caught when any scenario catches it, and counts once", () => {
  const fault = missed({ kind: "row", table: "polls", count: 1, ...answered });
  const s = summarize([check([fault]), check([{ ...fault, caught: true }]), check([missed({ kind: "uncalled", ...called })])]);
  expect(s).toMatchObject({ total: 2, caught: 1, percent: 50 });
  expect(s.missed.map((m) => m.fault.kind)).toEqual(["uncalled"]);
});

test("places are listed in the order of the files and of the scenarios in them, whichever worker finished first", () => {
  const at = (file: string, startedAt: number, where: string) => check([missed({ kind: "uncalled", ...called, at: where })], { file, startedAt });
  const s = summarize([at("/repo/b.yaml", 1, "third"), at("/repo/a.yaml", 9, "second"), at("/repo/a.yaml", 5, "first")]);
  expect(s.missed.map((m) => m.fault.at)).toEqual(["first", "second", "third"]);
});

test("--min-score isn't met by a run that tried nothing", () => {
  const none = summarize([check([], { stopped: "it failed" })]);
  expect(belowScore(none, 80)).toBe("no bug was tried, so --min-score 80 isn't met");
  expect(belowScore(none, 0)).toBeUndefined();
  expect(belowScore(none, undefined)).toBeUndefined();
});

test("the percentage is rounded down, so 100% means every bug", () => {
  const caught = Array.from({ length: 299 }, (_, i) => ({ ...missed({ kind: "row", table: `t${i}`, count: 1, ...answered }), caught: true }));
  expect(summarize([check([...caught, missed({ kind: "uncalled", ...called })])]).percent).toBe(99);
});

test("a field one scenario requires to be there can only have another value", () => {
  const fault = { kind: "field", path: ["title"], sample: "Tea", type: "string", ...answered };
  const s = summarize([check([missed(fault, { unmissed: true })]), check([missed(fault, { unmissed: false })])]);
  expect(s.missed[0]).toMatchObject({ unmissed: false });
});

test("what nothing noticed is grouped by where it happens, with the checks that would, in the scenario's language", () => {
  const results = [
    missed({ kind: "field", path: ["id"], type: "number", volatile: true, ...answered }, { unmissed: true }),
    missed({ kind: "field", path: ["owner", "name"], type: "string", sample: "Ann", ...answered }, { unmissed: false }),
    missed({ kind: "row", table: "polls", count: 1, ...answered }),
    missed({ kind: "column", table: "polls", column: "title", sample: "Tea", ...answered }),
    missed({ kind: "column", table: "polls", column: "open", sample: true, ...answered }),
    missed({ kind: "twice", times: 1, ...called }),
    missed({ kind: "sent", body: "json", path: ["text"], sample: "New: Tea", ...called }),
  ];
  expect(text(check(results))).toBe(`slicetest: the scenarios notice 0 of 7 bugs (0%). They all still pass when the app does this:

POST /polls → 201
  ✗ leaves id out of the response
  ✗ answers another owner.name
    check  expect: { json: { id: { $type: number }, owner: { name: Ann } } }
  ✗ doesn't store the new polls row
  ✗ stores another title, open in polls
    check  - { db: polls, where: { title: Tea, open: true }, expect: { count: 1 } }
  tried in scenarios/polls.scenario.yaml (creates a poll)

slack: POST /hook
  ✗ makes the call twice
  ✗ sends another text
    check  - { received: slack, call: POST /hook, times: 1, when: { json: { text: "New: Tea" } } }
  tried in scenarios/polls.scenario.yaml (creates a poll)
`);
  const ts = text(check(results, { file: "/repo/scenarios/polls.test.ts" }));
  expect(ts).toContain('check  expect(res.json).toMatchObject({ id: expect.any(Number), owner: { name: "Ann" } });');
  expect(ts).toContain('check  await expect(db).toHaveRow("polls", { title: "Tea", open: true }, 1);');
  expect(ts).toContain('check  expect(stub("slack")).toHaveReceivedTimes(1, "POST", "/hook", { json: { text: "New: Tea" } });');
});

test("an update, a delete, a short list, an empty page, a wrong status and a call never made", () => {
  const out = text(check([
    missed({ kind: "status", to: 500, ...answered }),
    missed({ kind: "list", path: ["items"], length: 3, ...answered }),
    missed({ kind: "body", ...answered }),
    missed({ kind: "update", table: "orders", column: "status", sample: "paid", ...answered }),
    missed({ kind: "delete", table: "holds", count: 2, key: { id: 4 }, ...answered }),
    missed({ kind: "uncalled", ...called }),
  ]));
  expect(out).toContain("✗ answers 500 instead of 201\n");
  expect(out).toContain("✗ leaves the last entry out of items\n");
  expect(out).toContain("✗ answers with an empty body\n    check  expect: { status: 201, json: { items: { $len: 3 } } }\n");
  expect(out).toContain("✗ leaves status of orders as it was\n    check  - { db: orders, where: { status: paid }, expect: { count: 1 } }\n");
  expect(out).toContain("✗ doesn't delete the holds rows\n    check  - { db: holds, where: { id: 4 }, expect: { count: 0 } }\n");
  expect(out).toContain("✗ never makes the call\n    check  - { received: slack, call: POST /hook }\n");
});

test("several new rows are asked for by how many db.changes() lists, not one", () => {
  const results = [missed({ kind: "row", table: "lines", count: 3, inserted: 4, ...answered })];
  expect(text(check(results))).toContain("✗ doesn't store the new lines rows\n    check  - { changes: { lines: { inserted: 4 } } }\n");
  expect(text(check(results, { file: "/repo/a.test.ts" }))).toContain('check  expect((await db.changes())["lines"]?.inserted).toHaveLength(4);');
  // The scenario deleted them again: there is no number to ask for.
  expect(text(check([missed({ kind: "row", table: "lines", count: 3, ...answered })]))).not.toContain("check");
});

test("a field of every entry of a list has no check on one line, so none is made up", () => {
  const out = text(check([missed({ kind: "field", path: ["items", null, "id"], type: "number", ...answered }, { unmissed: true })]));
  expect(out).toContain("  ✗ leaves items[].id out of the response\n  tried in");
});

test("a GraphQL call is checked by its operation", () => {
  const github = { at: "github: POST /graphql (CreateIssue)", stub: "github", endpoint: "POST /graphql (CreateIssue)" };
  const results = [missed({ kind: "sent", body: "json", path: ["title"], sample: "Bug", ...github })];
  expect(text(check(results))).toContain("- { received: github, graphql: CreateIssue, when: { variables: { title: Bug } } }");
  expect(text(check(results, { file: "/repo/a.test.ts" }))).toContain('expect(stub("github")).toHaveReceivedGraphQL("CreateIssue", { title: "Bug" });');
});

test("scenarios that couldn't be tried are named, and a run with nothing to try says so", () => {
  const stopped = check([], { stopped: "it failed when run a second time with nothing changed: nope" });
  expect(text(stopped)).toBe(`slicetest: no bugs to try: the scenarios that passed got no response, wrote no row and made no stub call.

Not tried:
  scenarios/polls.scenario.yaml (creates a poll): it failed when run a second time with nothing changed: nope
`);
  expect(text(check([{ ...missed({ kind: "row", table: "polls", count: 1, ...answered }), caught: true }]))).toBe("slicetest: the scenarios notice the 1 bug tried (100%).\n");
});

test("the job summary has the score and a row per place", () => {
  const { markdown } = formatMutation(summarize([check([missed({ kind: "uncalled", ...called }), missed({ kind: "twice", times: 1, ...called })])]), "/repo");
  expect(markdown).toBe(`### slicetest: the scenarios notice 0 of 2 bugs (0%)

| Where | Nothing fails when the app |
|---|---|
| \`slack: POST /hook\` | never makes the call<br>makes the call twice |
`);
});

test("a name with a pipe or a backslash stays in its cell of the GitHub summary's table", () => {
  const { markdown } = formatMutation(summarize([check([missed({ kind: "column", table: "t", column: "a\\|b", ...answered, at: "GET /a|b → 200" })])]), "/repo");
  expect(markdown).toContain(String.raw`| ${"`"}GET /a\|b → 200${"`"} | stores another a\\\|b in t |`);
});
