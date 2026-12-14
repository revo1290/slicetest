import { expect } from "vitest";
import { scenario } from "slicetest";

scenario("the app stopped serving right after it became ready", async ({ http }) => {
  await new Promise((r) => setTimeout(r, 100));
  expect(await http.get("/")).toHaveStatus(200);
});
