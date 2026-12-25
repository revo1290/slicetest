import { expect } from "vitest";
import { scenario } from "slicetest";

scenario("everything the diagnostics name", async ({ http, stub }) => {
  stub("pay").on("POST", "/charge").reply(() => {
    throw new Error("pay stub exploded");
  });
  const res = await http.get("/work");
  expect(res.status).toBe(418);
});

scenario("a request nobody answered", async ({ http }) => {
  await http.get("/crash").catch(() => {});
});

// Vitest's timeout ends the scenario while the request is still out.
scenario("a request the app never answers", async ({ http }) => {
  await http.get("/hang");
}, 3000);
