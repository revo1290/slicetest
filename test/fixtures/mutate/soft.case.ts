import { expect } from "vitest";
import { scenario } from "slicetest";

scenario("fails softly", async ({ http }) => {
  expect.soft((await http.get("/greeting")).json).toEqual({ hello: "nobody" });
});
