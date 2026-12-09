// What the SQL Server driver does on a real server: resets, copies of a template and read-only queries.
// CI runs it against SQL Server 2022 and 2025 through SLICETEST_DATABASE_URL (sqlserver://…). The macOS and
// Windows jobs have no Linux containers and no SQL Server: skipped there.
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { Db } from "../../src/database/db.js";
import { mssqlEngine } from "../../src/database/drivers/mssql.js";
import type { Admin, Driver } from "../../src/database/drivers/driver.js";

const given = process.env.SLICETEST_DATABASE_URL && /^(sqlserver|mssql):/.test(process.env.SLICETEST_DATABASE_URL) ? process.env.SLICETEST_DATABASE_URL : undefined;
const noServer = !given && (process.platform === "win32" || process.env.SLICETEST_DB_SERVER === "local");
let server: { url: string; stop: () => Promise<unknown> } | undefined;
let admin: Admin;
let url = "";
let driver: Driver;
let db: Db;
const name = `slicetest_mssql_${process.pid}`;

describe.skipIf(noServer)("SQL Server", () => {
  beforeAll(async () => {
    if (!given) server = await mssqlEngine.startContainer(mssqlEngine.defaultImage, false, { acceptEula: true });
    admin = await mssqlEngine.admin(given ?? server!.url);
    for (const d of await admin.databases(name)) await admin.drop(d);
    await admin.create(name);
    url = admin.urlFor(name);
    driver = await mssqlEngine.driver(url);
    await driver.exec(`
      CREATE SCHEMA billing;
      GO
      CREATE TABLE users (id INT IDENTITY(1,1) PRIMARY KEY, name NVARCHAR(50) NOT NULL);
      CREATE TABLE posts (id BIGINT IDENTITY(1,1) PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id), title NVARCHAR(100));
      CREATE TABLE settings ([key] NVARCHAR(50) PRIMARY KEY, value NVARCHAR(100));
      CREATE TABLE fresh (id INT IDENTITY(1,1) PRIMARY KEY, x INT);
      CREATE TABLE billing.invoices (id INT IDENTITY(100,10) PRIMARY KEY, total INT);
      CREATE TABLE a (id INT PRIMARY KEY, b_id INT NULL);
      CREATE TABLE b (id INT PRIMARY KEY, a_id INT NULL REFERENCES a(id));
      ALTER TABLE a ADD CONSTRAINT a_b FOREIGN KEY (b_id) REFERENCES b(id);
      CREATE TABLE labels (code NVARCHAR(20) PRIMARY KEY, user_id INT NULL REFERENCES users(id));
      GO
    `);
    db = await Db.connect(driver, url, { schemas: ["dbo", "billing"], keep: ["labels"] });
    await db.reset();
  }, 300_000);

  afterAll(async () => {
    await db?.close();
    if (admin) {
      for (const d of await admin.databases(name)) await admin.drop(d);
      await admin.close();
    }
    await server?.stop();
  });

  test("a table and the tables that reference it are emptied, and ids start at the seed again", async () => {
    await db.query("INSERT INTO users (name) VALUES ('ada')");
    await db.query("INSERT INTO posts (user_id, title) VALUES (1, 'hi')");
    await db.query("INSERT INTO billing.invoices (total) VALUES (3)");
    await db.reset();
    for (const t of ["users", "posts", "billing.invoices"]) expect(await db.count(t), t).toBe(0);
    expect(await db.insert("users", { name: "bob" })).toEqual([{ id: 1, name: "bob" }]);
    expect(await db.insert("billing.invoices", { total: 1 })).toEqual([{ id: 100, total: 1 }]);
    await db.reset();
  });

  test("an identity no row ever used, and one reset twice, still start at the seed", async () => {
    await db.reset();
    expect(await db.insert("fresh", { x: 1 })).toEqual([{ id: 1, x: 1 }]);
    await db.reset();
    await db.reset();
    expect(await db.insert("fresh", { x: 2 })).toEqual([{ id: 1, x: 2 }]);
    await db.reset();
  });

  test("tables whose foreign keys form a cycle are emptied, and their constraints are trusted again", async () => {
    await db.query("INSERT INTO a (id) VALUES (1); INSERT INTO b (id, a_id) VALUES (1, 1); UPDATE a SET b_id = 1");
    await db.reset();
    expect(await db.count("a")).toBe(0);
    expect(await db.count("b")).toBe(0);
    expect(await db.query("SELECT name FROM sys.foreign_keys WHERE is_not_trusted = 1 OR is_disabled = 1")).toEqual([]);
  });

  test("a kept table that references an emptied one is emptied with it, as Postgres's CASCADE does", async () => {
    await db.query("INSERT INTO labels (code) VALUES ('kept')");
    await db.reset();
    expect(await db.count("labels")).toBe(1);
    await db.query("INSERT INTO users (name) VALUES ('ada'); INSERT INTO labels (code, user_id) VALUES ('ref', 1)");
    await db.reset();
    expect(await db.count("labels")).toBe(0);
  });

  test("a write another connection hasn't committed is waited for, then emptied, also with READ_COMMITTED_SNAPSHOT", async () => {
    for (const snapshot of ["OFF", "ON"]) {
      await admin.close();
      admin = await mssqlEngine.admin(given ?? server!.url);
      const other = await mssqlEngine.driver(admin.urlFor("master"));
      await other.exec(`ALTER DATABASE [${name}] SET READ_COMMITTED_SNAPSHOT ${snapshot} WITH ROLLBACK IMMEDIATE`);
      await other.close();
      await db.close();
      driver = await mssqlEngine.driver(url);
      db = await Db.connect(driver, url, { schemas: ["dbo", "billing"], keep: ["labels"] });
      const app = await mssqlEngine.driver(url);
      try {
        // No identity: nothing but the uncommitted row says the table was written.
        await app.exec("BEGIN TRANSACTION; INSERT INTO settings VALUES ('late', 'write')");
        const reset = db.reset();
        await new Promise((r) => setTimeout(r, 300));
        await app.exec("COMMIT");
        await reset;
        expect(await db.count("settings"), snapshot).toBe(0);
      } finally {
        await app.close();
      }
    }
  });

  test("db.insert with an explicit id, and the app's next row continues after it", async () => {
    expect(await db.insert("users", { id: 41, name: "x" })).toEqual([{ id: 41, name: "x" }]);
    await db.query("INSERT INTO users (name) VALUES ('y')");
    expect(await db.rows("users", { name: "y" })).toEqual([{ id: 42, name: "y" }]);
    // IDENTITY_INSERT is switched off again: an explicit id in another table works.
    await db.insert("users", { name: "parent" });
    expect(await db.insert("posts", { id: 7, user_id: 41, title: "t" })).toEqual([{ id: 7, user_id: 41, title: "t" }]);
    await db.reset();
  });

  test("rows, limits, lists and the sql tag use SQL Server's syntax", async () => {
    await db.insert("users", [{ name: "Ada" }, { name: "Grace" }, { name: "Linus" }]);
    expect(await db.count("users", { name: ["Ada", "Grace"] })).toBe(2);
    expect(await db.count("users", { name: [] })).toBe(0);
    expect(await db.rows("users", {}, { orderBy: "-id", limit: 1 })).toEqual([{ id: 3, name: "Linus" }]);
    expect(await db.sql`SELECT name FROM users WHERE id > ${1} ORDER BY id`).toEqual([{ name: "Grace" }, { name: "Linus" }]);
    await db.reset();
  });

  test("db.readOnly runs one SELECT and nothing else", async () => {
    await db.insert("settings", { key: "a", value: "b" });
    for (const sql of ["DELETE FROM settings", "SELECT 1; DELETE FROM settings", "COMMIT; DELETE FROM settings", "SELECT * INTO settings_copy FROM settings", "EXEC sp_who", "TRUNCATE TABLE settings", "UPDATE settings SET value = 'x'"]) {
      await expect(db.readOnly(sql), sql).rejects.toThrow();
    }
    expect(await db.readOnly("SELECT count(*) AS n FROM settings")).toEqual([{ n: 1 }]);
    expect(await db.readOnly("WITH s AS (SELECT [key] FROM settings) SELECT * FROM s")).toEqual([{ key: "a" }]);
    expect(await db.query("SELECT OBJECT_ID('settings_copy') AS id")).toEqual([{ id: null }]);
    expect(await db.rows("settings")).toEqual([{ key: "a", value: "b" }]);
    await db.reset();
  });

  test("a copy of a template has its tables and rows; dropping it removes the copy and the template's backup", async () => {
    const template = `${name}_tpl`;
    await admin.create(template);
    const t = await mssqlEngine.driver(admin.urlFor(template));
    await t.exec("CREATE TABLE plans (id INT PRIMARY KEY, name NVARCHAR(20)); INSERT INTO plans VALUES (1, 'free')");
    await t.close();
    await admin.clone(template, `${name}_w1`);
    await admin.clone(template, `${name}_w2`);
    for (const w of [`${name}_w1`, `${name}_w2`]) {
      const c = await mssqlEngine.driver(admin.urlFor(w));
      expect(await c.query("SELECT * FROM plans"), w).toEqual([{ id: 1, name: "free" }]);
      await c.close();
    }
    expect((await admin.databases(name)).sort()).toEqual([name, template, `${name}_w1`, `${name}_w2`].sort());
    const master = await mssqlEngine.driver(admin.urlFor("master"));
    const [{ dir }] = (await master.query<{ dir: string }>("SELECT CAST(SERVERPROPERTY('InstanceDefaultBackupPath') AS nvarchar(400)) AS dir")) as [{ dir: string }];
    const file = `${dir.replace(/[\\/]+$/, "")}${dir.includes("\\") ? "\\" : "/"}${template}.bak`;
    const exists = async () => (await master.query("EXEC master.dbo.xp_fileexist @p1", [file]))[0]!["File Exists"];
    expect(await exists()).toBe(1);
    await admin.drop(`${name}_w1`);
    await admin.drop(template);
    expect((await admin.databases(name)).sort()).toEqual([name, `${name}_w2`].sort());
    expect(await exists()).toBe(0);
    await master.close();
  });
});
