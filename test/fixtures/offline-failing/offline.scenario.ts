import { expect } from "vitest";
import { scenario } from "slicetest";

scenario("a step that fails because offline refused a host", async ({ http }) => {
  expect(await http.get("/feed")).toHaveStatus(200);
});
