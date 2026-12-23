import { expect } from "vitest";
import { scenario } from "slicetest";

scenario("counts its assertions", async ({ http }) => {
  expect.assertions(1);
  expect((await http.get("/greeting")).json).toEqual({ hello: "world" });
});

scenario("asserts only when the greeting is right", async ({ http }) => {
  expect.hasAssertions();
  const res = await http.post("/orders", { qty: 1 });
  if (res.status === 400) expect(res.json).toBeTruthy();
});

scenario("an inline snapshot", async ({ http }) => {
  expect((await http.get("/page")).text).toMatchInlineSnapshot(`"<h1>Orders</h1>"`);
});
