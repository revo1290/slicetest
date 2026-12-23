// What a reset between scenarios leaves behind on a real Postgres. CI also runs this against 15 to 18 through
// SLICETEST_DATABASE_URL, and on macOS and Windows against the installed server (SLICETEST_DB_SERVER=local).
import { afterAll, beforeAll, expect, test } from "vitest";
import { Db, rowEditor } from "../../src/database/db.js";
import { findPostgres, startLocalPostgres } from "../../src/database/drivers/local-postgres.js";
import { postgres } from "../../src/database/drivers/postgres.js";
import type { Driver } from "../../src/database/drivers/driver.js";

const given = process.env.SLICETEST_DATABASE_URL && /^postgres(ql)?:/.test(process.env.SLICETEST_DATABASE_URL) ? process.env.SLICETEST_DATABASE_URL : undefined;
let server: { url: string; stop: () => Promise<unknown> } | undefined;
let url = "";
let driver: Driver;
let db: Db;
const name = `slicetest_reset_${process.pid}`;

beforeAll(async () => {
  if (!given && process.env.SLICETEST_DB_SERVER === "local") {
    const install = await findPostgres();
    if (!install) throw new Error("SLICETEST_DB_SERVER=local, but no PostgreSQL is installed");
    server = await startLocalPostgres(install, false);
  } else if (!given) server = await postgres.startContainer(postgres.defaultImage, false);
  const admin = await postgres.driver(given ?? server!.url);
  await admin.exec(`DROP DATABASE IF EXISTS ${name}`);
  await admin.exec(`CREATE DATABASE ${name}`);
  await admin.close();
  const u = new URL(given ?? server!.url);
  u.pathname = `/${name}`;
  url = u.toString();
  driver = await postgres.driver(url);
  await driver.exec(`
    CREATE SCHEMA billing;
    CREATE TABLE users (id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE posts (id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id), title TEXT);
    CREATE TABLE tags (id INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, label TEXT);
    CREATE TABLE receipts (id INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, qty INT NOT NULL, total INT GENERATED ALWAYS AS (qty * 2) STORED, doc JSONB, tags TEXT[] NOT NULL DEFAULT '{a,b}', at TIMESTAMPTZ NOT NULL DEFAULT '2026-01-02T03:04:05Z');
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE untouched (id BIGSERIAL PRIMARY KEY);
    CREATE TABLE events (id BIGSERIAL, at DATE NOT NULL, PRIMARY KEY (id, at)) PARTITION BY RANGE (at);
    CREATE TABLE events_2026 PARTITION OF events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
    CREATE TABLE billing.invoices (id BIGSERIAL PRIMARY KEY, total INT);
  `);
  db = await Db.connect(driver, url, { schemas: ["public", "billing"], keep: [] });
  await db.reset();
}, 120_000);

afterAll(async () => {
  await db?.close();
  if (given) {
    const admin = await postgres.driver(given);
    await admin.exec(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => admin.exec(`DROP DATABASE IF EXISTS ${name}`));
    await admin.close();
  }
  await server?.stop();
});

const filenode = async (table: string) => (await driver.query<{ f: string }>("SELECT pg_relation_filenode($1)::text AS f", [table]))[0]!.f;

test("rows in a table and in the tables that reference it are emptied, and ids start at 1 again", async () => {
  const [ada] = await db.query<{ id: number }>("INSERT INTO users (name) VALUES ('ada') RETURNING id");
  await db.query("INSERT INTO posts (user_id, title) VALUES ($1, 'hi')", [ada!.id]);
  await db.query("INSERT INTO billing.invoices (total) VALUES (3)");
  await db.query("INSERT INTO events (at) VALUES ('2026-05-01')");
  await db.reset();
  for (const t of ["users", "posts", "billing.invoices", "events"]) expect(await db.count(t), t).toBe(0);
  expect((await db.query("INSERT INTO users (name) VALUES ('bob') RETURNING id"))[0]).toEqual({ id: 1 });
  expect((await db.query("INSERT INTO billing.invoices (total) VALUES (1) RETURNING id"))[0]).toEqual({ id: 1 });
  expect((await db.query("INSERT INTO events (at) VALUES ('2026-06-01') RETURNING id"))[0]).toEqual({ id: 1 });
  await db.reset();
});

test("an empty table whose ids were used starts at 1 again: a serial and an identity column", async () => {
  await db.query("INSERT INTO users (name) VALUES ('a'), ('b')");
  await db.query("INSERT INTO tags (label) VALUES ('x')");
  await db.query("DELETE FROM users");
  await db.query("DELETE FROM tags");
  await db.reset();
  expect((await db.query("INSERT INTO users (name) VALUES ('c') RETURNING id"))[0]).toEqual({ id: 1 });
  expect((await db.query("INSERT INTO tags (label) VALUES ('y') RETURNING id"))[0]).toEqual({ id: 1 });
  await db.reset();
});

test("a table no scenario wrote is left alone: its file isn't replaced by an empty one", async () => {
  const before = await filenode("untouched");
  await db.query("INSERT INTO settings VALUES ('a', 'b')");
  await db.reset();
  expect(await db.count("settings")).toBe(0);
  expect(await filenode("untouched")).toBe(before);
});

test("a write the app hasn't committed when the scenario ends is waited for, then emptied", async () => {
  const app = await postgres.driver(url);
  try {
    await app.exec("BEGIN; INSERT INTO settings VALUES ('late', 'write'); INSERT INTO events_2026 (id, at) VALUES (9, '2026-02-01')");
    const reset = db.reset();
    await new Promise((r) => setTimeout(r, 300));
    await app.exec("COMMIT");
    await reset;
    expect(await db.count("settings")).toBe(0);
    expect(await db.count("events")).toBe(0);
  } finally {
    await app.close();
  }
});

test("--mutate puts a deleted row back as it was, with its id, JSON and computed columns", async () => {
  const [stored] = await db.insert("receipts", { qty: 2, doc: JSON.stringify([{ sku: "a" }, "b"]) });
  const editor = rowEditor(db)!;
  await editor.remove("receipts", stored!);
  expect(await db.count("receipts")).toBe(0);
  await editor.add("receipts", stored!);
  expect(await db.rows("receipts")).toEqual([stored]);
  await editor.set("receipts", stored!, { qty: 3, doc: stored!.doc });
  expect(await db.rows("receipts")).toEqual([{ ...stored, qty: 3, total: 6 }]);
  await expect(editor.set("receipts", { ...stored, id: 99 }, { qty: 4 })).rejects.toThrow("no row");
  await db.reset();
});
