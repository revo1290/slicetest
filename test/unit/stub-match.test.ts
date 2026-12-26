import { describe, expect, test } from "vitest";
import { conditionMismatch, matchConditions, type MatchOptions } from "../../src/stubs/match.js";
import type { RecordedCall } from "../../src/stubs/stub.js";
import { toMatchers } from "../../src/scenario-yaml/matchers.js";

const call = {
  method: "POST",
  path: "/graphql",
  query: new URLSearchParams("q=tea&q=tea"),
  headers: { "x-drink": "tea" },
  body: "tea",
  json: { drink: "tea", list: ["tea"] },
  form: { drink: "tea" },
  graphql: { operation: "Tea", variables: { drink: "tea" } },
} as unknown as RecordedCall;

/** A YAML `when:` as a stub step reads it. */
const yaml = (when: unknown) => toMatchers(when) as MatchOptions;

// A RegExp with `g` or `y` resumes after its last match: the same call matched, then didn't, then did.
describe.each(["g", "y"])("a condition with the %s flag gives the same answer every time", (flags) => {
  const re = (source = "tea") => new RegExp(source, flags);
  const conditions: [string, () => MatchOptions][] = [
    ["query", () => ({ query: { q: re() } })],
    ["a repeated query parameter", () => ({ query: { q: [re(), re()] } })],
    ["headers", () => ({ headers: { "x-drink": re() } })],
    ["body", () => ({ body: re() })],
    ["json", () => ({ json: { drink: re(), list: [re()] } })],
    ["form", () => ({ form: { drink: re() } })],
    ["a GraphQL operation", () => ({ graphql: { operation: re("Tea") } })],
    ["GraphQL variables", () => ({ graphql: { variables: { drink: re() } } })],
    ["expect.stringMatching", () => ({ query: { q: expect.stringMatching(re()) }, json: { drink: expect.stringMatching(re()) } })],
    ["YAML $regex", () => yaml({ query: { q: { $regex: "tea", $options: flags } }, json: { drink: { $regex: "tea", $options: flags } } })],
    ["YAML $regex inside other matchers", () => yaml({ json: { drink: { $oneOf: [{ $regex: "tea", $options: flags }] }, list: { $contains: { $regex: "tea", $options: flags } } } })],
  ];

  test.each(conditions)("%s", (_, condition) => {
    const match = condition();
    expect([1, 2, 3].map(() => matchConditions(match, call))).toEqual([true, true, true]);
    expect([1, 2].map(() => conditionMismatch(match, call))).toEqual([undefined, undefined]);
  });
});

test("$regex still says no, and `y` still matches from the start only", () => {
  expect(matchConditions(yaml({ json: { drink: { $regex: "coffee", $options: "g" } } }), call)).toBe(false);
  expect(matchConditions(yaml({ json: { drink: { $regex: "ea", $options: "y" } } }), call)).toBe(false);
  expect(conditionMismatch(yaml({ query: { q: { $regex: "coffee", $options: "g" } } }), call)).toBe('query q: expected StringMatching, got ["tea","tea"]');
});
