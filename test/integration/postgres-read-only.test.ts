// What a statement run read-only can leave behind or reach on a real Postgres. CI runs this against 14 to 18 through
// SLICETEST_DATABASE_URL, and on macOS and Windows against the installed server (SLICETEST_DB_SERVER=local).
import { afterAll, beforeAll, expect, test } from "vitest";
import { Db, readOnlyNote } from "../../src/database/db.js";
import { findPostgres, startLocalPostgres } from "../../src/database/drivers/local-postgres.js";
import { postgres } from "../../src/database/drivers/postgres.js";
import type { Driver } from "../../src/database/drivers/driver.js";

const given = process.env.SLICETEST_DATABASE_URL && /^postgres(ql)?:/.test(process.env.SLICETEST_DATABASE_URL) ? process.env.SLICETEST_DATABASE_URL : undefined;
let server: { url: string; stop: () => Promise<unknown> } | undefined;
const name = `slicetest_ro_${process.pid}`;
// Not a superuser and without CREATEROLE: what a managed database may give.
const plain = `slicetest_plain_${process.pid}`;

const at = (database: string, user?: string) => {
  const u = new URL(given ?? server!.url);
  u.pathname = `/${database}`;
  if (user) {
    u.username = user;
    u.password = "plain";
  }
  return u.toString();
};
const connect = async (url: string) => Db.connect(await postgres.driver(url), url, { schemas: ["public", "billing"], keep: [] });

let admin: Driver;
let app: Driver;
let db: Db;

const readers = async () => (await admin.query<{ rolname: string }>("SELECT rolname FROM pg_roles WHERE starts_with(rolname, $1)", [`${name}_ro_`])).map((r) => r.rolname);
const free = async (key: number) => {
  const [r] = await app.query<{ got: boolean }>("SELECT pg_try_advisory_lock($1) AS got", [key]);
  if (r!.got) await app.query("SELECT pg_advisory_unlock($1)", [key]);
  return r!.got;
};

beforeAll(async () => {
  if (!given && process.env.SLICETEST_DB_SERVER === "local") {
    const install = await findPostgres();
    if (!install) throw new Error("SLICETEST_DB_SERVER=local, but no PostgreSQL is installed");
    server = await startLocalPostgres(install, false);
  } else if (!given) server = await postgres.startContainer(postgres.defaultImage, false);
  admin = await postgres.driver(given ?? server!.url);
  await admin.exec(`DROP DATABASE IF EXISTS ${name}`);
  await admin.exec(`CREATE DATABASE ${name}`);
  await admin.exec(`DROP ROLE IF EXISTS ${plain}`);
  await admin.exec(`CREATE ROLE ${plain} LOGIN PASSWORD 'plain'`);
  app = await postgres.driver(at(name));
  await app.exec(`
    CREATE SCHEMA billing;
    CREATE TABLE users (id SERIAL PRIMARY KEY, name TEXT);
    CREATE TABLE billing.invoices (total INT);
    CREATE TABLE notes (owner TEXT);
    ALTER TABLE notes ENABLE ROW LEVEL SECURITY;
    INSERT INTO users (name) VALUES ('ada');
    INSERT INTO billing.invoices VALUES (3);
    INSERT INTO notes VALUES ('someone else');
  `);
  db = await connect(at(name));
}, 120_000);

afterAll(async () => {
  await db?.close();
  await app?.close();
  if (admin) {
    await admin.exec(`DROP DATABASE IF EXISTS ${name}`).catch(() => {});
    await admin.exec(`DROP ROLE IF EXISTS ${plain}`).catch(() => {});
    await admin.close();
  }
  await server?.stop();
});

test("an advisory lock a read-only statement takes is gone when it returns", async () => {
  await db.readOnly("SELECT pg_advisory_lock(42), pg_advisory_lock_shared(43)");
  expect([await free(42), await free(43)]).toEqual([true, true]);
});

test("a lock the scenario took itself stays", async () => {
  await db.query("SELECT pg_advisory_lock(44)");
  try {
    await db.readOnly("SELECT 1");
    expect(await free(44)).toBe(false);
  } finally {
    await db.query("SELECT pg_advisory_unlock(44)");
  }
});

test("a read-only statement can't end another connection, read a server file or become another role", async () => {
  const [{ pid, me } = { pid: 0, me: "" }] = await app.query<{ pid: number; me: string }>("SELECT pg_backend_pid() AS pid, current_user AS me");
  for (const sql of [
    `SELECT pg_terminate_backend(${pid})`,
    "SELECT pg_read_file('PG_VERSION')",
    `SELECT set_config('role', '${me}', true), pg_read_file('PG_VERSION')`,
    `SELECT set_config('session_authorization', '${me}', true), pg_read_file('PG_VERSION')`,
  ]) {
    await expect(db.readOnly(sql), sql).rejects.toThrow(/permission denied|must be|only .*may|superuser/i);
  }
  expect(await app.query("SELECT 1 AS alive")).toEqual([{ alive: 1 }]);
  expect(readOnlyNote(db)).toBeUndefined();
});

test("it still reads what the database's user reads: every schema, rows under row security, the search path", async () => {
  expect(await db.readOnly("SELECT name FROM users")).toEqual([{ name: "ada" }]);
  expect(await db.readOnly("SELECT total FROM billing.invoices")).toEqual([{ total: 3 }]);
  expect(await db.readOnly("SELECT owner FROM notes")).toEqual([{ owner: "someone else" }]);
  await db.query("SET search_path = billing, public");
  try {
    expect(await db.readOnly("SELECT total FROM invoices")).toEqual([{ total: 3 }]);
  } finally {
    await db.query("RESET search_path");
  }
});

test("a statement started while another runs is in a read-only transaction too", async () => {
  const slow = db.readOnly("SELECT pg_sleep(0.3)");
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(await db.readOnly("SELECT current_setting('transaction_read_only') AS ro")).toEqual([{ ro: "on" }]);
  await slow;
});

test("the role made for it goes with the connection", async () => {
  const own = await connect(at(name));
  const before = await readers();
  await own.readOnly("SELECT 1");
  expect((await readers()).length).toBe(before.length + 1);
  await own.close();
  expect(await readers()).toEqual(before);
});

test("where no such role can be made, it runs as the database's user, says so, and still releases its locks", async () => {
  // Its own, as a managed database gives one, and without row security.
  await admin.exec(`CREATE DATABASE ${name}_plain OWNER ${plain}`);
  const limited = await connect(at(`${name}_plain`, plain));
  try {
    await limited.readOnly("SELECT pg_advisory_lock(45)");
    const other = await postgres.driver(at(`${name}_plain`));
    expect(await other.query("SELECT pg_try_advisory_lock(45) AS got")).toEqual([{ got: true }]);
    await other.close();
    expect(await limited.readOnly("SELECT current_user AS u")).toEqual([{ u: plain }]);
    expect(readOnlyNote(limited)).toMatch(/ran as the database's own user.*permission denied/s);
  } finally {
    await limited.close();
    await admin.exec(`DROP DATABASE ${name}_plain WITH (FORCE)`);
  }
});

test("a user row security applies to isn't swapped for a role that would see other rows", async () => {
  const limited = await connect(at(name, plain));
  try {
    expect(await limited.readOnly("SELECT current_user AS u")).toEqual([{ u: plain }]);
    expect(readOnlyNote(limited)).toMatch(/row level security/);
  } finally {
    await limited.close();
  }
});

test("dropping a database also drops the roles a killed run left for it", async () => {
  const gone = `${name}_gone`;
  await admin.exec(`CREATE DATABASE ${gone}`);
  const left = await connect(at(gone));
  await left.readOnly("SELECT 1");
  const count = async () => (await admin.query("SELECT 1 FROM pg_roles WHERE starts_with(rolname, $1)", [`${gone}_ro_`])).length;
  expect(await count()).toBe(1);
  const server = await postgres.admin(at("postgres"));
  try {
    await server.drop(gone);
    expect(await count()).toBe(0);
  } finally {
    await server.close();
    await left.close().catch(() => {});
  }
});
