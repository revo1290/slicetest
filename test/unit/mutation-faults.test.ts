import { expect, test } from "vitest";
import { another, change, leaves } from "../../src/mutation/values.js";
import { endpoint, plan, type Observation } from "../../src/mutation/faults.js";

const seen = (o: Partial<Observation> = {}): Observation => ({ responses: [], writes: [], calls: [], ...o });
const ids = (o: Observation, control = o) => plan(o, control).map((f) => f.id);

test("another value keeps the shape of the one it replaces, so only a check of the value itself notices", () => {
  expect(another(1200)).toBe(1201);
  expect(another(true)).toBe(false);
  expect(another("paid")).toBe("paie");
  expect(another("99")).toBe("90");
  expect(another("犬")).toBe("x");
  expect(another("x")).toBe("y");
  expect(another("")).toBe("x");
  expect(another("2026-01-31T10:00:00.000Z")).toBe("2026-02-01T10:00:00.000Z");
  expect(another("2026-12-31")).toBe("2027-01-01");
  expect(another("5f0c7e1a-1111-4222-8333-94445555666f")).toBe("5f0c7e1a-1111-4222-8333-944455556660");
  expect(another(new Date("2026-01-01T00:00:00Z"))).toEqual(new Date("2026-01-02T00:00:00Z"));
});

test("there is no other value for null, bytes or a structure", () => {
  for (const v of [null, undefined, Buffer.from("a"), { a: 1 }, [1]]) expect(another(v)).toBeUndefined();
});

test("a list's elements share one path, and an empty list or object is a leaf", () => {
  const found = leaves({ total: 2, items: [{ id: 1, tags: [] }, { id: 2, tags: ["a"] }] });
  expect([...found].map(([, l]) => [l.path, l.values])).toEqual([
    [["total"], [2]],
    [["items", null, "id"], [1, 2]],
    [["items", null, "tags"], [[]]],
    [["items", null, "tags", null], ["a"]],
  ]);
});

test("a change touches every element of a list, leaves the original alone and says when it found nothing", () => {
  const body = { items: [{ id: 1 }, { id: 2 }] };
  expect(change(body, ["items", null, "id"], "another")).toEqual({ value: { items: [{ id: 2 }, { id: 3 }] }, changed: true });
  expect(change(body, ["items", null, "id"], "missing")).toEqual({ value: { items: [{}, {}] }, changed: true });
  expect(change(body, ["items"], "shorter")).toEqual({ value: { items: [{ id: 1 }] }, changed: true });
  expect(change(body, ["total"], "another")).toEqual({ value: body, changed: false });
  expect(body).toEqual({ items: [{ id: 1 }, { id: 2 }] });
});

test("a field called __proto__ is changed like any other", () => {
  const body = JSON.parse('{"__proto__": 1}');
  expect(JSON.stringify(change(body, ["__proto__"], "another").value)).toBe('{"__proto__":2}');
});

test("ids in a path are one endpoint", () => {
  expect(endpoint("get", "/polls/12/votes")).toBe("GET /polls/:id/votes");
  expect(endpoint("GET", "/o/5f0c7e1a-1111-4222-8333-94445555666f")).toBe("GET /o/:id");
  expect(endpoint("GET", "/o/01HZX3QK9V7B2M4N6P8R")).toBe("GET /o/:id");
  expect(endpoint("GET", "/v1/recurring-subscriptions?page=2")).toBe("GET /v1/recurring-subscriptions");
});

test("a response can have the wrong status, wrong fields and a short list", () => {
  const o = seen({ responses: [{ endpoint: "GET /polls", status: 200, text: "…", json: { items: [{ id: 1 }], next: null } }] });
  expect(ids(o)).toEqual([
    "GET /polls → 200|status",
    'GET /polls → 200|field|["items",null,"id"]',
    'GET /polls → 200|field|["next"]',
    'GET /polls → 200|list|["items"]',
  ]);
});

test("an error response is only asked about its status: the wording of a message isn't a contract", () => {
  const o = seen({ responses: [{ endpoint: "POST /polls", status: 400, text: "…", json: { error: "title is required" } }] });
  expect(plan(o, o)).toMatchObject([{ kind: "status", to: 200 }]);
});

test("a page can be empty, and an empty answer has only its status", () => {
  const page = seen({ responses: [{ endpoint: "GET /", status: 200, text: "<h1>Hi</h1>" }] });
  expect(ids(page)).toEqual(["GET / → 200|status", "GET / → 200|body"]);
  const none = seen({ responses: [{ endpoint: "DELETE /x", status: 204, text: "" }] });
  expect(ids(none)).toEqual(["DELETE /x → 204|status"]);
});

test("a value that differs in the control run is only asked to be there", () => {
  const at = (createdAt: string) => seen({ responses: [{ endpoint: "GET /a", status: 200, text: "…", json: { createdAt } }] });
  const [, field] = plan(at("2026-01-01T00:00:00Z"), at("2026-01-01T00:00:05Z"));
  expect(field).toMatchObject({ kind: "field", volatile: true });
  expect(field).not.toHaveProperty("sample");
});

test("what the control run didn't do is left out", () => {
  const o = seen({ calls: [{ stub: "slack", endpoint: "POST /hook", reads: false, body: "json", value: { text: "hi" } }] });
  expect(plan(o, seen())).toEqual([]);
});

const row = { id: 1, title: "Tea", note: null, created_at: "2026-01-01T00:00:00Z" };
const wrote = (created_at: string) =>
  seen({ writes: [{ endpoint: "POST /polls", status: 201, keys: { polls: ["id"] }, changes: { polls: { inserted: [{ ...row, created_at }], updated: [], deleted: [] } } }] });

test("an inserted row can be lost or hold other values, except its key, nulls and what changes from run to run", () => {
  expect(ids(wrote("2026-01-01T00:00:00Z"), wrote("2026-01-01T00:00:09Z"))).toEqual([
    "POST /polls → 201|row|polls",
    'POST /polls → 201|column|["polls","title"]',
  ]);
});

test("several rows are one bug that knows their number, over all requests to the endpoint", () => {
  const lines = (n: number) => ({ endpoint: "POST /orders", status: 201, keys: { lines: ["id"] }, changes: { lines: { inserted: Array.from({ length: n }, (_, i) => ({ id: i, sku: `s${i}` })), updated: [], deleted: [] } } });
  const o = seen({ writes: [lines(2), lines(1)], inserted: { lines: 4 } });
  expect(plan(o, o)[0]).toMatchObject({ kind: "row", count: 3, inserted: 4 });
});

test("an update can be lost column by column, and a delete can not happen", () => {
  const o = seen({
    writes: [{
      endpoint: "POST /orders/:id/pay", status: 200, keys: { orders: ["id"], holds: ["id"] },
      changes: {
        orders: { inserted: [], deleted: [], updated: [{ key: { id: 1 }, before: { id: 1, status: "new" }, after: { id: 1, status: "paid" }, changed: ["status"] }] },
        holds: { inserted: [], updated: [], deleted: [{ id: 4 }] },
      },
    }],
  });
  expect(plan(o, o)).toMatchObject([{ kind: "update", table: "orders", column: "status", sample: "paid" }, { kind: "delete", table: "holds", count: 1, key: { id: 4 } }]);
});

test("rows of a table without a primary key are left alone: they can't be told apart", () => {
  const o = wrote("x");
  o.writes[0]!.keys = { polls: [] };
  expect(plan(o, o)).toEqual([]);
});

test("a call that writes can be missing, doubled or wrong; one that reads can only be wrong", () => {
  const call = { stub: "slack", endpoint: "POST /hook", body: "json" as const, value: { text: "hi" } };
  expect(ids(seen({ calls: [{ ...call, reads: false }, { ...call, reads: false }] }))).toEqual([
    "slack: POST /hook|uncalled",
    "slack: POST /hook|twice",
    'slack: POST /hook|sent|["text"]',
  ]);
  expect(ids(seen({ calls: [{ ...call, reads: true }] }))).toEqual(['slack: POST /hook|sent|["text"]']);
});
