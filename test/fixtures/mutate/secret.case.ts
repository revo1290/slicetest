import { expect } from "vitest";
import { scenario } from "slicetest";

let first: unknown;

scenario("gets the same password", async ({ http }) => {
  const { json } = await http.get("/session");
  first ??= json;
  expect(json).toEqual(first);
});
