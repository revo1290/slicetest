import { expect } from "vitest";
import { scenario } from "slicetest";

scenario("greets within the quota", async ({ http }) => {
  expect(await http.get("/greeting")).toHaveStatus(200);
  expect(await http.get("/quota")).toHaveStatus(200);
});
