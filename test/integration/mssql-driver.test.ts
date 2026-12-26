// What the SQL Server driver does on a real server: resets, copies of a template and read-only queries.
// CI supplies SLICETEST_DATABASE_URL (sqlserver://…) for the SQL Server jobs. Skip
// on Windows and in local mode unless an existing SQL Server URL is supplied.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { Db, rowEditor } from "../../src/database/db.js";
import { mssqlEngine } from "../../src/database/drivers/mssql.js";
import type { Admin, Driver } from "../../src/database/drivers/driver.js";
import { clearScenarioDeadline, setScenarioDeadline } from "../../src/environment/deadline.js";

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
      CREATE TABLE receipts (id INT IDENTITY(1,1) PRIMARY KEY, qty INT NOT NULL, total AS (qty * 2), doc NVARCHAR(MAX), version ROWVERSION, at DATETIME2(3) NOT NULL DEFAULT '2026-01-02T03:04:05');
      CREATE TABLE a (id INT PRIMARY KEY, b_id INT NULL);
      CREATE TABLE b (id INT PRIMARY KEY, a_id INT NULL REFERENCES a(id));
      ALTER TABLE a ADD CONSTRAINT a_b FOREIGN KEY (b_id) REFERENCES b(id);
      CREATE TABLE labels (code NVARCHAR(20) PRIMARY KEY, user_id INT NULL REFERENCES users(id));
      CREATE TABLE audit (id INT IDENTITY(1,1) PRIMARY KEY, message NVARCHAR(50));
      CREATE TABLE notes (id INT IDENTITY(1,1) PRIMARY KEY, body NVARCHAR(50));
      CREATE TABLE archived (id INT PRIMARY KEY, gone BIT NOT NULL DEFAULT 0);
      CREATE TABLE x (id INT PRIMARY KEY, y_id INT NULL);
      CREATE TABLE y (id INT PRIMARY KEY, x_id INT NULL REFERENCES x(id));
      ALTER TABLE x ADD CONSTRAINT x_y FOREIGN KEY (y_id) REFERENCES y(id);
      ALTER TABLE x NOCHECK CONSTRAINT x_y;
      CREATE TABLE p (id INT PRIMARY KEY, q_id INT NULL);
      CREATE TABLE q (id INT PRIMARY KEY, p_id INT NULL REFERENCES p(id));
      ALTER TABLE p WITH NOCHECK ADD CONSTRAINT p_q FOREIGN KEY (q_id) REFERENCES q(id);
      CREATE TABLE events (id INT IDENTITY(1,1) PRIMARY KEY, at DATETIME2(3) NOT NULL);
      CREATE SEQUENCE order_numbers START WITH 1;
      GO
      CREATE TRIGGER notes_audit ON notes AFTER DELETE AS INSERT INTO audit (message) SELECT CONCAT('deleted ', id) FROM deleted;
      GO
      CREATE TRIGGER archived_soft ON archived INSTEAD OF DELETE AS UPDATE archived SET gone = 1 WHERE id IN (SELECT id FROM deleted);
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
    expect(await db.query("SELECT name FROM sys.foreign_keys WHERE (is_not_trusted = 1 OR is_disabled = 1) AND parent_object_id IN (OBJECT_ID('a'), OBJECT_ID('b'))")).toEqual([]);
  });

  test("a foreign key the schema keeps disabled or untrusted stays so after a reset", async () => {
    await db.query("INSERT INTO x (id, y_id) VALUES (1, 99); INSERT INTO y (id, x_id) VALUES (1, 1)");
    await db.query("INSERT INTO p (id) VALUES (1); INSERT INTO q (id, p_id) VALUES (1, 1); UPDATE p SET q_id = 1");
    await db.reset();
    for (const t of ["x", "y", "p", "q"]) expect(await db.count(t), t).toBe(0);
    expect(await db.query("SELECT name, is_disabled, is_not_trusted FROM sys.foreign_keys WHERE name IN ('x_y', 'p_q') ORDER BY name")).toEqual([
      { name: "p_q", is_disabled: false, is_not_trusted: true },
      { name: "x_y", is_disabled: true, is_not_trusted: true },
    ]);
  });

  test("the app's triggers don't run during a reset: nothing is written back, and soft deletes still empty the table", async () => {
    await db.query("INSERT INTO notes (body) VALUES ('a'), ('b'); INSERT INTO audit (message) VALUES ('kept by the app')");
    await db.query("INSERT INTO archived (id) VALUES (1), (2)");
    await db.reset();
    for (const t of ["notes", "audit", "archived"]) expect(await db.count(t), t).toBe(0);
    expect(await db.insert("audit", { message: "next" })).toEqual([{ id: 1, message: "next" }]);
    expect(await db.query("SELECT name FROM sys.triggers WHERE is_disabled = 1")).toEqual([]);
    await db.query("DELETE FROM notes");
    await db.reset();
  });

  test("a table kept as schema.table is left alone", async () => {
    const own = await mssqlEngine.driver(url);
    const kept = await Db.connect(own, url, { schemas: ["dbo"], keep: ["dbo.settings", "labels"] });
    try {
      await kept.query("INSERT INTO settings VALUES ('theme', 'dark')");
      await kept.reset();
      expect(await kept.count("settings")).toBe(1);
    } finally {
      await kept.close();
    }
    await db.reset();
    expect(await db.count("settings")).toBe(0);
  });

  test("a reset leaves the connection as it found it: XACT_ABORT off", async () => {
    await db.query("INSERT INTO users (name) VALUES ('ada')");
    await db.reset();
    expect(await db.query("SELECT CAST(@@OPTIONS & 16384 AS int) AS xact_abort")).toEqual([{ xact_abort: 0 }]);
  });

  test("a Date is bound as datetime2, to the millisecond", async () => {
    const at = new Date("2026-01-01T00:00:00.005Z");
    expect(await db.insert("events", { at })).toEqual([{ id: 1, at }]);
    expect(await db.query("SELECT id FROM events WHERE at = @p1", [at])).toEqual([{ id: 1 }]);
    await db.reset();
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
    for (const sql of ["DELETE FROM settings", "SELECT 1; DELETE FROM settings", "COMMIT; DELETE FROM settings", "SELECT * INTO settings_copy FROM settings", "EXEC sp_who", "TRUNCATE TABLE settings", "UPDATE settings SET value = 'x'", "SELECT NEXT VALUE FOR order_numbers AS n", "SELECT 1 AS a, (NEXT VALUE FOR dbo.order_numbers) AS n"]) {
      await expect(db.readOnly(sql), sql).rejects.toThrow();
    }
    expect(await db.readOnly("SELECT count(*) AS n FROM settings")).toEqual([{ n: 1 }]);
    expect(await db.readOnly("WITH s AS (SELECT [key] FROM settings) SELECT * FROM s")).toEqual([{ key: "a" }]);
    expect(await db.query("SELECT OBJECT_ID('settings_copy') AS id")).toEqual([{ id: null }]);
    expect(await db.rows("settings")).toEqual([{ key: "a", value: "b" }]);
    expect(await db.query("SELECT NEXT VALUE FOR order_numbers AS n")).toEqual([{ n: 1 }]);
    await db.reset();
  });

  // msdb keeps backup_finish_date in whole seconds and create_date in milliseconds: compared as they are, a backup taken
  // in the second its template was created looked older, and was written again while another worker restored from it.
  test("a template is backed up once, also when its copies are made in the second it was created", async () => {
    const backups = (template: string) => driver.query("SELECT backup_set_id FROM msdb.dbo.backupset WHERE database_name = @p1", [template]);
    for (const round of [1, 2, 3]) {
      const template = `${name}_once${round}`;
      await admin.create(template);
      await admin.clone(template, `${name}_once${round}_w1`);
      await admin.clone(template, `${name}_once${round}_w2`);
      expect(await backups(template), `round ${round}`).toHaveLength(1);
      await admin.drop(template);
      // A template made again under that name must not be copied from the old backup.
      expect(await backups(template), `round ${round}`).toHaveLength(0);
      for (const w of [1, 2]) await admin.drop(`${template}_w${w}`);
    }
  });

  test("workers that copy the template at the same time all get their database", async () => {
    const template = `${name}_race`;
    await admin.create(template);
    const admins = await Promise.all([1, 2, 3, 4].map(() => mssqlEngine.admin(given ?? server!.url)));
    try {
      await Promise.all(admins.map((a, i) => a.clone(template, `${template}_w${i}`)));
      expect(await admin.databases(`${template}_w`)).toHaveLength(4);
    } finally {
      await Promise.all(admins.map((a) => a.close()));
      for (const d of await admin.databases(template)) await admin.drop(d);
    }
  });

  test("an error that ends in \"see previous errors\" includes them", async () => {
    // A name used twice: SQL Server sends 2714 (which name), then 1750, and the mssql package throws only the last.
    const failure = driver.exec("CREATE TABLE twice (id INT, CONSTRAINT x_y CHECK (id > 0))");
    await expect(failure).rejects.toThrow(/See previous errors/);
    await expect(failure).rejects.toThrow(/already an object named 'x_y'/);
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

  test("--mutate puts a deleted row back as it was, with its id, JSON and computed columns", async () => {
    const [stored] = await db.insert("receipts", { qty: 2, doc: JSON.stringify([{ sku: "a" }, "b"]) });
    const editor = rowEditor(db)!;
    await editor.remove("receipts", stored!);
    expect(await db.count("receipts")).toBe(0);
    await editor.add("receipts", stored!);
    expect(await db.rows("receipts")).toEqual([{ ...stored, version: expect.anything() }]);
    await editor.set("receipts", stored!, { qty: 3, doc: stored!.doc });
    expect(await db.rows("receipts")).toEqual([{ ...stored, qty: 3, total: 6, version: expect.anything() }]);
    await expect(editor.set("receipts", { ...stored, id: 99 }, { qty: 4 })).rejects.toThrow("no row");
    await db.reset();
  });

  test("a transaction left open fails the reset instead of waiting for ever", async () => {
    await db.reset();
    await db.query("INSERT INTO settings VALUES ('held', 'row')");
    const app = await mssqlEngine.driver(url);
    try {
      await app.exec("BEGIN TRANSACTION; UPDATE settings SET value = 'uncommitted'");
      setScenarioDeadline(Date.now(), 3000);
      const message = await db.reset().then(() => "reset", (e: Error) => e.message);
      expect(message).toContain("slicetest: couldn't reset the database: another connection still holds a lock");
      expect(message).toMatch(/a transaction open for \d+s/);
      await app.exec("ROLLBACK");
      clearScenarioDeadline();
      // slicetest's own connection is as it was.
      expect(await db.query("SELECT @@LOCK_TIMEOUT AS ms")).toEqual([{ ms: -1 }]);
      await db.reset();
      expect(await db.count("settings")).toBe(0);
    } finally {
      clearScenarioDeadline();
      await app.close();
    }
  }, 30_000);

  test("a seed that waits for a row the app holds fails the reset too", async () => {
    await db.reset();
    await db.query("INSERT INTO settings VALUES ('kept', 'row')");
    const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-reset-seed-"));
    await writeFile(path.join(dir, "seed.sql"), "UPDATE settings SET value = 'seeded' WHERE [key] = 'kept';");
    const seeded = await Db.connect(await mssqlEngine.driver(url), url, { schemas: ["dbo"], keep: ["labels", "settings"], seedFiles: [path.join(dir, "seed.sql")] });
    const app = await mssqlEngine.driver(url);
    try {
      await app.exec("BEGIN TRANSACTION; UPDATE settings SET value = 'uncommitted' WHERE [key] = 'kept'");
      setScenarioDeadline(Date.now(), 3000);
      const message = await seeded.reset().then(() => "reset", (e: Error) => e.message);
      expect(message).toContain("slicetest: couldn't reset the database: another connection still holds a lock");
      await app.exec("ROLLBACK");
      clearScenarioDeadline();
      expect(await seeded.query("SELECT @@LOCK_TIMEOUT AS ms")).toEqual([{ ms: -1 }]);
      await seeded.reset();
    } finally {
      clearScenarioDeadline();
      await app.close();
      await seeded.close();
      await db.query("DELETE FROM settings");
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
