// What a reset between scenarios leaves behind on a real MySQL. CI also runs this against MariaDB through
// SLICETEST_DATABASE_URL (mysql://…). The macOS and Windows jobs have no container runtime and no MySQL: skipped there.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { Db, rowEditor } from "../../src/database/db.js";
import { mysqlEngine } from "../../src/database/drivers/mysql.js";
import type { Driver } from "../../src/database/drivers/driver.js";
import { clearScenarioDeadline, setScenarioDeadline } from "../../src/environment/deadline.js";

const given = process.env.SLICETEST_DATABASE_URL && /^mysql:/.test(process.env.SLICETEST_DATABASE_URL) ? process.env.SLICETEST_DATABASE_URL : undefined;
let server: { url: string; stop: () => Promise<unknown> } | undefined;
let url = "";
let driver: Driver;
let db: Db;
const name = `slicetest_reset_${process.pid}`;
const noServer = !given && (process.platform === "win32" || process.env.SLICETEST_DB_SERVER === "local");

describe.skipIf(noServer)("MySQL reset", () => {
  beforeAll(async () => {
    if (!given) server = await mysqlEngine.startContainer(mysqlEngine.defaultImage, false);
    const admin = await mysqlEngine.driver(given ?? server!.url);
    await admin.exec(`DROP DATABASE IF EXISTS ${name}; CREATE DATABASE ${name}; DROP DATABASE IF EXISTS ${name}_billing; CREATE DATABASE ${name}_billing`);
    await admin.close();
    const u = new URL(given ?? server!.url);
    u.pathname = `/${name}`;
    url = u.toString();
    driver = await mysqlEngine.driver(url);
    await driver.exec(`
    CREATE TABLE users (id BIGINT AUTO_INCREMENT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE posts (id BIGINT AUTO_INCREMENT PRIMARY KEY, user_id BIGINT NOT NULL, title TEXT, FOREIGN KEY (user_id) REFERENCES users(id));
    CREATE TABLE receipts (id BIGINT AUTO_INCREMENT PRIMARY KEY, qty INT NOT NULL, total INT GENERATED ALWAYS AS (qty * 2) STORED, doc JSON, at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3));
    CREATE TABLE settings (\`key\` VARCHAR(50) PRIMARY KEY, value TEXT);
    CREATE TABLE ${name}_billing.invoices (id BIGINT AUTO_INCREMENT PRIMARY KEY, total INT);
  `);
    db = await Db.connect(driver, url, { schemas: ["public", `${name}_billing`], keep: [] });
    await db.reset();
  }, 180_000);

  afterAll(async () => {
    await db?.close();
    if (given) {
      const admin = await mysqlEngine.driver(given);
      await admin.exec(`DROP DATABASE IF EXISTS ${name}; DROP DATABASE IF EXISTS ${name}_billing`);
      await admin.close();
    }
    await server?.stop();
  });

  test("rows in a table and in the tables that reference it are emptied, and ids start at 1 again", async () => {
    await db.query("INSERT INTO users (name) VALUES ('ada')");
    await db.query("INSERT INTO posts (user_id, title) VALUES (1, 'hi')");
    await db.query(`INSERT INTO ${name}_billing.invoices (total) VALUES (3)`);
    await db.reset();
    for (const t of ["users", "posts", `${name}_billing.invoices`]) expect(await db.count(t), t).toBe(0);
    await db.query("INSERT INTO users (name) VALUES ('bob')");
    expect(await db.query("SELECT id FROM users")).toEqual([{ id: 1 }]);
    await db.reset();
  });

  test("a lock a read-only statement takes is gone when it returns, and the scenario's own stays", async () => {
    const lock = `${name}_ro`;
    await db.query(`SELECT GET_LOCK('${lock}_mine', 0)`);
    try {
      await db.readOnly(`SELECT GET_LOCK('${lock}', 0)`);
      expect(await db.query(`SELECT IS_FREE_LOCK('${lock}') AS free, IS_FREE_LOCK('${lock}_mine') AS mine`)).toEqual([{ free: 1, mine: 0 }]);
    } finally {
      await db.query(`SELECT RELEASE_LOCK('${lock}_mine')`);
    }
  });

  test("a statement started while another runs read-only can't write either", async () => {
    await driver.exec("CREATE FUNCTION ro_write() RETURNS INT DETERMINISTIC BEGIN INSERT INTO settings VALUES ('ro', 'x'); RETURN 1; END");
    try {
      const slow = db.readOnly("SELECT SLEEP(0.3)");
      await new Promise((resolve) => setTimeout(resolve, 100));
      await expect(db.readOnly("SELECT ro_write()")).rejects.toThrow(/READ ONLY/i);
      await slow;
      expect(await db.count("settings")).toBe(0);
    } finally {
      await driver.exec("DROP FUNCTION ro_write");
    }
  });

  test("an empty table whose ids were used starts at 1 again", async () => {
    await db.query("INSERT INTO users (name) VALUES ('a'), ('b')");
    await db.query("DELETE FROM users");
    await db.reset();
    await db.query("INSERT INTO users (name) VALUES ('c')");
    expect(await db.query("SELECT id FROM users")).toEqual([{ id: 1 }]);
    await db.reset();
  });

  test.each([
    // A metadata lock, which MySQL waits a year for, and a row lock, which it waits 50 s for.
    ["read", "SELECT * FROM users"],
    ["wrote", "INSERT INTO users (name) VALUES ('uncommitted')"],
  ])("a transaction left open that %s fails the reset, instead of waiting for it", async (_, statement) => {
    await db.reset();
    await db.query("INSERT INTO users (name) VALUES ('held')");
    const app = await mysqlEngine.driver(url);
    try {
      await app.exec(`START TRANSACTION; ${statement}`);
      setScenarioDeadline(Date.now(), 4000);
      const message = await db.reset().then(() => "reset", (e: Error) => e.message);
      expect(message).toContain("slicetest: couldn't reset the database: another connection still holds a lock");
      expect(message).toMatch(/a transaction open for \d+s/);
      // TRUNCATE runs with foreign key checks off; a failure must not leave them off for the scenario's own queries.
      expect(await db.query("SELECT @@foreign_key_checks AS fk")).toEqual([{ fk: 1 }]);
      await app.exec("ROLLBACK");
      clearScenarioDeadline();
      await db.reset();
      expect(await db.count("users")).toBe(0);
    } finally {
      clearScenarioDeadline();
      await app.close();
    }
  }, 20_000);

  test("a seed that waits for a row the app holds fails the reset too", async () => {
    await db.query("INSERT INTO settings VALUES ('kept', 'row')");
    const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-reset-seed-"));
    await writeFile(path.join(dir, "seed.sql"), "UPDATE settings SET value = 'seeded' WHERE `key` = 'kept';");
    const seeded = await Db.connect(await mysqlEngine.driver(url), url, { schemas: ["public"], keep: ["settings"], seedFiles: [path.join(dir, "seed.sql")] });
    const app = await mysqlEngine.driver(url);
    try {
      await app.exec("START TRANSACTION; UPDATE settings SET value = 'uncommitted' WHERE `key` = 'kept'");
      setScenarioDeadline(Date.now(), 4000);
      const message = await seeded.reset().then(() => "reset", (e: Error) => e.message);
      expect(message).toContain("slicetest: couldn't reset the database: another connection still holds a lock");
      expect(message).toMatch(/a transaction open for \d+s/);
      expect(message).not.toContain("uncommitted");
      await app.exec("ROLLBACK");
      clearScenarioDeadline();
      await seeded.reset();
      expect((await seeded.rows("settings")).map((r) => r.value)).toEqual(["seeded"]);
    } finally {
      clearScenarioDeadline();
      await app.close();
      await seeded.close();
      await db.query("DELETE FROM settings");
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("a write the app hasn't committed when the scenario ends is waited for, then emptied", async () => {
    const app = await mysqlEngine.driver(url);
    try {
      // No AUTO_INCREMENT: nothing but the uncommitted row says the table was written.
      await app.exec("START TRANSACTION; INSERT INTO settings VALUES ('late', 'write')");
      const reset = db.reset();
      await new Promise((r) => setTimeout(r, 300));
      await app.exec("COMMIT");
      await reset;
      expect(await db.count("settings")).toBe(0);
    } finally {
      await app.close();
    }
  });

  test("an uncommitted delete of every row is waited for, and the rows it leaves are emptied when it rolls back", async () => {
    await db.query("INSERT INTO settings VALUES ('a', 'b')");
    const app = await mysqlEngine.driver(url);
    try {
      await app.exec("START TRANSACTION; DELETE FROM settings");
      const reset = db.reset();
      await new Promise((r) => setTimeout(r, 300));
      await app.exec("ROLLBACK");
      await reset;
      expect(await db.count("settings")).toBe(0);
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
    // A JSON string is read back as a bare one, which isn't JSON any more.
    const [text] = await db.insert("receipts", { qty: 1, doc: JSON.stringify("b") });
    await editor.remove("receipts", text!);
    await editor.add("receipts", text!);
    expect(await db.rows("receipts", { id: text!.id })).toEqual([text]);
    await expect(editor.set("receipts", { ...stored, id: 99 }, { qty: 4 })).rejects.toThrow("no row");
    await db.reset();
  });
});
