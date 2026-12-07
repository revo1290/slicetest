import { scenario } from "slicetest";
import { expect } from "vitest";

const calls = process.env.COVERAGE_CALLS;

scenario.skipIf(calls === "skip")("the app is healthy", async ({ app, http }) => {
  expect((await fetch(new URL("/health", app.url))).status).toBe(204);
  if (calls === "two" || calls === "all") {
    expect((await http.get("/items/1")).status).toBe(200);
    expect((await http.get("/items/unknown")).status).toBe(404);
  }
  if (calls === "all") expect((await http.get("/items/gone")).status).toBe(410);
});
