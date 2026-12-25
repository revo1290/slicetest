import { expect } from "vitest";
import { scenario } from "slicetest";

// Order matters. The second scenario can't be reset while the first one's transaction is open; the third can.

scenario("the app leaves a transaction open", async ({ http }) => {
  expect(await http.post("/items/held")).toHaveStatus(202);
});

scenario("the next scenario can't be reset", () => {});

scenario("the one after it has a new app and an empty database", async ({ db }) => {
  expect(await db.count("items")).toBe(0);
});
