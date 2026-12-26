import { expect } from "vitest";
import { scenario } from "slicetest";

// Under `idle` the write has to come by itself. Otherwise the next scenario triggers it: a timer landed before the
// reset, or not within 5 s, when the Windows and macOS runners were busy.
const delayMs = process.env.ISOLATION_MODE?.includes("idle") ? 300 : 600_000;

// Order matters: each pair relies on the first scenario leaving state for the second.

scenario("cache: the first scenario fills the app's cache", async ({ http, db }) => {
  await db.insert("items", [{ body: "a" }, { body: "b" }]);
  expect((await http.get("/count")).json).toEqual({ count: 2 });
});

scenario("cache: the next scenario starts from an empty database, and so does the app's view of it", async ({ http, db }) => {
  expect(await db.count("items")).toBe(0);
  expect((await http.get("/count")).json).toEqual({ count: 0 });
});

scenario("delayed write: a scenario schedules a write and ends before it happens", async ({ http }) => {
  expect(await http.post("/items/later", { delayMs })).toHaveStatus(202);
});

scenario("delayed write: the next scenario doesn't receive the previous one's write", async ({ http, db }) => {
  expect(await http.post("/items/later/now")).toHaveStatus(204);
  expect(await db.count("items")).toBe(0);
});
