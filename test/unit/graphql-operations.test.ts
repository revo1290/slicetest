import { expect, test } from "vitest";
import { operations } from "../../src/protocols/graphql.js";

test("operations are listed in order, named or not, and an unkeyed selection set is an anonymous query", () => {
  expect(operations("query A { a } mutation B { b } subscription C { c }")).toEqual([
    { type: "query", name: "A" },
    { type: "mutation", name: "B" },
    { type: "subscription", name: "C" },
  ]);
  expect(operations("query { a }")).toEqual([{ type: "query", name: undefined }]);
  expect(operations("  { viewer { id } }")).toEqual([{ type: "query" }]);
  expect(operations("fragment F on T { id }")).toEqual([]);
});

test("a keyword inside a string, a block string or a comment is not an operation", () => {
  expect(operations('query A($s: String = "mutation X") { a }')).toEqual([{ type: "query", name: "A" }]);
  expect(operations('query A { a(s: "say \\"mutation Y\\" now") }')).toEqual([{ type: "query", name: "A" }]);
  expect(operations('query A { a(s: """\nmutation Z\n""") }')).toEqual([{ type: "query", name: "A" }]);
  expect(operations("# mutation W\nquery A { a }")).toEqual([{ type: "query", name: "A" }]);
});

test("an unterminated string ends at its line, and an unterminated block string is two quotes and one more", () => {
  expect(operations('query A { a(s: "oops }\nmutation B { b }')).toEqual([
    { type: "query", name: "A" },
    { type: "mutation", name: "B" },
  ]);
  expect(operations('"""\nmutation B { b }')).toEqual([{ type: "mutation", name: "B" }]);
});

test("documents built to defeat backtracking are read in linear time", () => {
  const started = Date.now();
  operations(`"${'\\"'.repeat(100_000)}`);
  operations('""'.repeat(100_000));
  operations(`"""${'"'.repeat(100_000)}`);
  operations(`${"#".repeat(100_000)}`);
  expect(Date.now() - started).toBeLessThan(1500);
});
