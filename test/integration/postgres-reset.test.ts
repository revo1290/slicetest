// What a reset between scenarios leaves behind on a real Postgres. CI also runs this against 15 to 18 through
// SLICETEST_DATABASE_URL, and on macOS and Windows against the installed server (SLICETEST_DB_SERVER=local).
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { Db, rowEditor } from "../../src/database/db.js";
import { findPostgres, startLocalPostgres } from "../../src/database/drivers/local-postgres.js";
import { postgres } from "../../src/database/drivers/postgres.js";
import { clearScenarioDeadline, setScenarioDeadline } from "../../src/environment/deadline.js";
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

test("a transaction left open fails the reset by what holds the lock, instead of waiting for it for ever", async () => {
  const app = await postgres.driver(url);
  try {
    await db.query("INSERT INTO settings VALUES ('held', 'row')");
    await app.exec("BEGIN; SELECT * FROM settings");
    setScenarioDeadline(Date.now(), 2000);
    const message = await db.reset().then(() => "reset", (e: Error) => e.message);
    expect(message).toContain("slicetest: couldn't reset the database: another connection still holds a lock");
    expect(message).toContain("the scenario's timeout of 2000ms ends then");
    expect(message).toMatch(/settings: idle in transaction for \d+s, last statement: BEGIN; SELECT \* FROM settings/);
    await expect(db.changesSinceStart()).rejects.toThrow("the database wasn't reset");
    await app.exec("ROLLBACK");
    // slicetest's own connection is as it was.
    expect(await db.query("SHOW lock_timeout")).toEqual([{ lock_timeout: "0" }]);
    clearScenarioDeadline();
    await db.reset();
    expect(await db.count("settings")).toBe(0);
    expect(await db.changesSinceStart()).toEqual({});
  } finally {
    clearScenarioDeadline();
    await app.close();
  }
}, 20_000);

/** A database of its own, migrated by `ddl`, to connect to as the test files of one worker do: one after the other. */
async function withMigrated(ddl: string, fn: (connect: (keep?: string[]) => Promise<Db>) => Promise<void>) {
  const own = `${name}_own`;
  await driver.exec(`DROP DATABASE IF EXISTS ${own}`);
  await driver.exec(`CREATE DATABASE ${own}`);
  const u = new URL(url);
  u.pathname = `/${own}`;
  const migrate = await postgres.driver(u.toString());
  await migrate.exec(ddl);
  await migrate.close();
  const open: Db[] = [];
  try {
    await fn(async (keep = []) => {
      const connected = await Db.connect(await postgres.driver(u.toString()), u.toString(), { schemas: ["public"], keep });
      open.push(connected);
      return connected;
    });
  } finally {
    for (const d of open) await d.close();
    await driver.exec(`DROP DATABASE ${own} WITH (FORCE)`);
  }
}

test("a sequence no column owns is set back to what the migrations left it at, also for a later connection", async () => {
  const ddl = `CREATE SEQUENCE order_no; CREATE SEQUENCE invoice_no; SELECT setval('invoice_no', 1000);
    CREATE TABLE orders (no INT NOT NULL DEFAULT nextval('order_no'), invoice INT NOT NULL DEFAULT nextval('invoice_no'))`;
  await withMigrated(ddl, async (connect) => {
    const take = async (d: Db) => (await d.query("INSERT INTO orders DEFAULT VALUES RETURNING no, invoice"))[0];
    const first = await connect();
    for (let scenario = 0; scenario < 3; scenario++) {
      await first.reset();
      expect(await take(first)).toEqual({ no: 1, invoice: 1001 });
    }
    // The next test file's: the values are no longer what the migrations left.
    const second = await connect();
    await second.reset();
    expect(await take(second)).toEqual({ no: 1, invoice: 1001 });
  });
});

test("a sequence a kept table takes its default from, and one db.keep names, are not set back", async () => {
  const ddl = `CREATE SEQUENCE ref_no; CREATE TABLE refs (id INT PRIMARY KEY DEFAULT nextval('ref_no'));
    CREATE SEQUENCE audit_no; CREATE SCHEMA other; CREATE SEQUENCE other.n`;
  await withMigrated(ddl, async (connect) => {
    const d = await connect(["refs", "audit_no"]);
    const take = async () => (await d.query("INSERT INTO refs DEFAULT VALUES RETURNING id, nextval('audit_no')::int AS audit, nextval('other.n')::int AS other"))[0];
    await d.reset();
    expect(await take()).toEqual({ id: 1, audit: 1, other: 1 });
    await d.reset();
    // Rewound, the kept table's next insert would take an id it holds; `other` isn't in db.schemas.
    expect(await take()).toEqual({ id: 2, audit: 2, other: 2 });
  });
});

// Pins what docs/state-isolation.md says of them.
test("a materialized view is left as it is, and db.seed can set it back; a sequence made during the run starts over", async () => {
  await driver.exec(`CREATE MATERIALIZED VIEW names AS SELECT name FROM users; CREATE SEQUENCE ticket START 5;`);
  const names = async () => (await db.query("SELECT name FROM names")).map((r) => r.name);
  const ticket = async () => (await db.query<{ n: number }>("SELECT nextval('ticket') AS n"))[0]!.n;
  await db.query("INSERT INTO users (name) VALUES ('ada'); REFRESH MATERIALIZED VIEW names");
  expect([await ticket(), await ticket()]).toEqual([5, 6]);
  await db.reset();
  expect([await names(), await ticket()]).toEqual([["ada"], 5]);

  const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-reset-seed-"));
  await writeFile(path.join(dir, "seed.sql"), "REFRESH MATERIALIZED VIEW names; ALTER SEQUENCE ticket RESTART WITH 100;");
  const seeded = await Db.connect(await postgres.driver(url), url, { schemas: ["public", "billing"], keep: [], seedFiles: [path.join(dir, "seed.sql")] });
  try {
    await seeded.reset();
    expect([await names(), await ticket()]).toEqual([[], 100]);
  } finally {
    await seeded.close();
    await driver.exec("DROP MATERIALIZED VIEW names; DROP SEQUENCE ticket");
    await rm(dir, { recursive: true, force: true });
  }
});

test("a seed that waits for a lock the app holds fails the reset too", async () => {
  await driver.exec("CREATE SEQUENCE ticket");
  const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-reset-seed-"));
  await writeFile(path.join(dir, "seed.sql"), "ALTER SEQUENCE ticket RESTART;");
  const seeded = await Db.connect(await postgres.driver(url), url, { schemas: ["public", "billing"], keep: [], seedFiles: [path.join(dir, "seed.sql")] });
  const app = await postgres.driver(url);
  try {
    await app.exec("BEGIN; SELECT nextval('ticket')");
    setScenarioDeadline(Date.now(), 2000);
    const message = await seeded.reset().then(() => "reset", (e: Error) => e.message);
    expect(message).toContain("slicetest: couldn't reset the database: another connection still holds a lock");
    expect(message).toMatch(/ticket: idle in transaction for \d+s, last statement: BEGIN; SELECT nextval\(\?\)/);
    await app.exec("ROLLBACK");
    clearScenarioDeadline();
    expect(await seeded.query("SHOW lock_timeout")).toEqual([{ lock_timeout: "0" }]);
    await seeded.reset();
  } finally {
    clearScenarioDeadline();
    await app.close();
    await seeded.close();
    await driver.exec("DROP SEQUENCE ticket");
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);
