import { expect } from "vitest";
import { scenario } from "slicetest";

scenario("rows come back typed like Postgres's: numbers, booleans, computed columns", async ({ http, db }) => {
  const res = await http.post("/posts", { authorId: 1, title: "Hello World" });

  expect(res).toHaveStatus(201);
  expect(await db.one("posts", { id: res.json.id })).toEqual({ id: 1, author_id: 1, title: "Hello World", published: false, status: "draft", slug: "hello-world" });
  await expect(db).toHaveRow("audit", { message: "post 1" });
});

scenario("the reset restarts identities and re-applies the seed", async ({ http, db }) => {
  expect((await http.post("/posts", { authorId: 1, title: "again" })).json).toEqual({ id: 1 });
  expect(await db.rows("authors")).toEqual([{ id: 1, name: "Ada" }]);
});

scenario("keep leaves reference data alone", async ({ db }) => {
  expect(await db.rows("categories")).toEqual([{ code: "news", label: "News" }]);
});

scenario("db.insert returns the stored row, also from a table with a trigger, and db.changes reports updates by key", async ({ http, db }) => {
  const [post] = await db.insert("posts", { author_id: 1, title: "Draft" });
  expect(post).toMatchObject({ id: 1, published: false, slug: "draft" });
  await db.checkpoint();

  await http.post(`/posts/${post!.id}/publish`);

  expect(await db.changes()).toEqual({
    posts: { inserted: [], updated: [{ key: { id: 1 }, before: expect.objectContaining({ published: false }), after: expect.objectContaining({ published: true }), changed: ["published"] }], deleted: [] },
  });
  expect((await http.get("/feed")).json).toEqual([{ id: 1, title: "Draft", author: "Ada" }]);
});

scenario("filters, counts, limits and the sql tag use SQL Server's placeholders", async ({ db }) => {
  await db.insert("authors", [{ name: "Grace" }, { name: "Linus" }]);

  expect(await db.count("authors", { name: ["Ada", "Grace"] })).toBe(2);
  expect(await db.count("authors", { name: [] })).toBe(0);
  expect(await db.sql`SELECT name FROM authors WHERE id > ${1} ORDER BY id`).toEqual([{ name: "Grace" }, { name: "Linus" }]);
  expect(await db.rows("authors", {}, { orderBy: "-id", limit: 1 })).toEqual([{ id: 3, name: "Linus" }]);
});

scenario("db.make fills required columns, CHECK lists and the parent rows foreign keys need", async ({ db }) => {
  const post = await db.make("posts");
  expect(post).toEqual({ id: 1, author_id: 2, title: "title-1", published: false, status: "draft", slug: "title-1" });
  expect(await db.one("authors", { id: 2 })).toEqual({ id: 2, name: "name-2" });
  // SQL Server stores IN ('topic', 'series') as [kind]='series' OR [kind]='topic': the order written is lost.
  expect(await db.make("tags")).toEqual({ id: 1, label: "label-3", kind: "series" });
});

scenario("db.readOnly runs one reading query and nothing else", async ({ db }) => {
  for (const sql of ["DELETE FROM categories", "SELECT 1; DELETE FROM categories", "COMMIT; DELETE FROM categories", "SELECT * INTO ro_copy FROM categories"]) {
    await expect(db.readOnly(sql), sql).rejects.toThrow();
  }
  expect(await db.readOnly("SELECT count(*) AS n FROM categories")).toEqual([{ n: 1 }]);
  expect(await db.query("SELECT OBJECT_ID('ro_copy') AS id")).toEqual([{ id: null }]);
});
