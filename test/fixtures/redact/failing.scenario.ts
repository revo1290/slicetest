import { expect } from "vitest";
import { scenario } from "../../../src/index.js";

// Joined, so the source frames Vitest prints don't hold the values the test looks for.
const secret = (name: string) => ["pw", "S3CRET", name].join("-");
const issued = ["tok", "S3CRET", "issued"].join("-");
const wanted = ["tok", "S3CRET", "wanted"].join("-");

scenario("the real values are compared, and the trace hides them", async ({ http, stub, db, trace }) => {
  stub("slack").on("POST", "/hook").reply(200, { ok: true });
  const res = await http.post("/login", { email: "ann@example.test", password: secret("a") });
  expect(res.json.access_token).toBe(issued);
  expect((await db.one("users")).api_token).toBe(issued);
  expect((await http.get("/me", { headers: { authorization: `Bearer ${res.json.access_token}` } })).status).toBe(200);
  const text = JSON.stringify(await trace());
  expect(text.includes("S3CRET")).toBe(false);
  expect(text).toContain("[redacted]");
});

scenario("a failed status shows the diagnostics", async ({ http, stub }) => {
  stub("slack").on("POST", "/hook", { headers: { authorization: ["Bearer", "S3CRET-expected-1"].join(" ") } }).reply(200);
  const res = await http.post("/login", { email: "ann@example.test", password: secret("b") });
  expect(res).toHaveStatus(201);
});

scenario("a failed comparison of a credential", async ({ http, stub }) => {
  stub("slack").on("POST", "/hook").reply(200);
  const res = await http.post("/login", { email: "ann@example.test", password: secret("c") });
  expect(res.json).toEqual({ id: 1, access_token: wanted });
});
