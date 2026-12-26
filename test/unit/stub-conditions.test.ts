import { expect, test } from "vitest";
import { conditionMismatch, matchConditions } from "../../src/stubs/match.js";
import type { RecordedCall } from "../../src/stubs/stub.js";

const call = (given: Partial<Record<keyof RecordedCall, unknown>>) => ({ headers: {}, query: new URLSearchParams(), body: "", ...given }) as unknown as RecordedCall;

test("a json list condition needs as many items as it names, not only a matching start", () => {
  const got = call({ json: { items: ["a", "b"] } });
  expect(matchConditions({ json: { items: ["a"] } }, got)).toBe(false);
  expect(conditionMismatch({ json: { items: ["a"] } }, got)).toBe("json.items: expected 1 item(s), got 2");
  expect(matchConditions({ json: { items: ["a", "b"] } }, got)).toBe(true);
});

test("a query list condition needs the parameter exactly that many times", () => {
  const got = call({ query: new URLSearchParams("ids=1&ids=2&ids=3") });
  expect(matchConditions({ query: { ids: ["1", "2"] } }, got)).toBe(false);
  expect(conditionMismatch({ query: { ids: ["1", "2"] } }, got)).toBe('query ids: expected ["1", "2"], got ["1","2","3"]');
  expect(matchConditions({ query: { ids: ["1", "2", "3"] } }, got)).toBe(true);
});

// `RegExp.test(undefined)` tests the text "undefined".
test("a condition on a parameter or header that wasn't sent is not met, whatever the pattern accepts", () => {
  expect(matchConditions({ query: { q: /.*/ } }, call({}))).toBe(false);
  expect(matchConditions({ headers: { "x-tenant": /^[a-z]+$/ } }, call({}))).toBe(false);
  expect(conditionMismatch({ headers: { "x-tenant": /^[a-z]+$/ } }, call({}))).toBe("header x-tenant: expected /^[a-z]+$/, got nothing");
});
