import { expect } from "vitest";
import { scenario } from "slicetest";

const order = async ({ http, stub }: Parameters<Parameters<typeof scenario>[1]>[0]) => {
  stub("pay").on("POST", "/charges").reply(200);
  return http.post("/orders", { item: "tea", qty: 2 });
};

scenario("an order is stored, charged once and answered", async (ctx) => {
  const res = await order(ctx);
  expect(res).toHaveStatus(201);
  expect(res.json).toEqual({ id: 1, item: "tea", createdAt: expect.any(String) });
  await expect(ctx.db).toHaveRow("orders", { id: 1, item: "tea", qty: 2, status: "new" });
  await expect(ctx.db).toHaveRow("lines", { order_id: 1, note: "first of tea" });
  expect(ctx.stub("pay")).toHaveReceivedTimes(1, "POST", "/charges", { form: { item: "tea", amount: "200" } });
});

scenario("an order is refused without an item", async ({ http }) => {
  expect(await http.post("/orders", { qty: 1 })).toHaveStatus(400);
});

scenario("orders are listed", async ({ http, db }) => {
  await db.make("orders", { item: "tea", status: "new" });
  await db.make("orders", { item: "rice", status: "new" });
  expect.soft((await http.get("/orders")).status).toBe(200);
  expect((await http.get("/orders")).json).toMatchObject({ items: [{ item: "tea" }, { item: "rice" }] });
});

scenario("an order is paid, then deleted", async ({ http, db }) => {
  await db.make("orders", { status: "new" });
  expect(await http.post("/orders/1/pay")).toHaveStatus(204);
  await expect(db).toHaveRow("orders", { id: 1, status: "paid" });
  await http.delete("/orders/1");
});
