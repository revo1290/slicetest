import { expect, test } from "vitest";
import { pathHint } from "../../src/stubs/match.js";

test("a path that differs only by trailing slashes is called out, however many", () => {
  expect(pathHint("/v1/charges", "/v1/charges/")).toBe("path is /v1/charges/, the route is /v1/charges (trailing slash)");
  expect(pathHint("/v1/charges///", "/v1/charges")).toBe("path is /v1/charges, the route is /v1/charges/// (trailing slash)");
});

test("a very long run of slashes is read in linear time", () => {
  const started = Date.now();
  expect(pathHint("/a", `/a${"/".repeat(200_000)}x`)).toContain("the route is /a");
  expect(Date.now() - started).toBeLessThan(1000);
});

test("letter case, a base-URL prefix and a missing prefix each get their own hint", () => {
  expect(pathHint("/V1/Charges", "/v1/charges")).toContain("(letter case)");
  expect(pathHint("/v1/charges", "/api/v1/charges")).toContain("is the base URL's path (/api) in the env value?");
  expect(pathHint("/api/v1/charges", "/v1/charges")).toContain("may lack /api");
  expect(pathHint("/a", "/b")).toBe("path is /b, the route is /a");
  expect(pathHint(/^\/a/, "/b")).toBe("path /b doesn't match /^\\/a/");
});
