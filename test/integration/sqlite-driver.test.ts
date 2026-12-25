import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { existsSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { Db, rowEditor } from "../../src/database/db.js";
import { sqliteEngine, sqlitePath } from "../../src/database/drivers/sqlite.js";
import { clearScenarioDeadline, setScenarioDeadline } from "../../src/environment/deadline.js";

test("the driver holds the WAL index from connect on, before the app starts and while it is restarted", async () => {
  const { url, stop } = await sqliteEngine.startContainer("", false);
  const admin = await sqliteEngine.admin(url);
  try {
    await admin.create("a");
    const file = path.join(sqlitePath(url), "a.db");
    expect(existsSync(`${file}-shm`)).toBe(false);
    const driver = await sqliteEngine.driver(admin.urlFor("a"));
    try {
      expect(existsSync(`${file}-shm`)).toBe(true);
    } finally {
      await driver.close();
    }
  } finally {
    await admin.close();
    await stop();
  }
});

test("slicetest's own commits skip fsync: the test database is thrown away, and resets took seconds on Windows", async () => {
  const { url, stop } = await sqliteEngine.startContainer("", false);
  const admin = await sqliteEngine.admin(url);
  try {
    await admin.create("a");
    const driver = await sqliteEngine.driver(admin.urlFor("a"));
    try {
      expect(await driver.query("PRAGMA synchronous")).toEqual([{ synchronous: 0 }]);
    } finally {
      await driver.close();
    }
  } finally {
    await admin.close();
    await stop();
  }
});

test("a mistyped table or column in a db helper is answered with the names there are", async () => {
  const { url, stop } = await sqliteEngine.startContainer("", false);
  const admin = await sqliteEngine.admin(url);
  try {
    await admin.create("a");
    const driver = await sqliteEngine.driver(admin.urlFor("a"));
    await driver.exec("CREATE TABLE todos (id INTEGER PRIMARY KEY, title TEXT)");
    const db = await Db.connect(driver, admin.urlFor("a"), { schemas: ["public"], keep: [], seedFiles: [] });
    try {
      const column = 'todos has no column "titel" (columns: id, title); did you mean "title"?';
      await expect(db.rows("todos", { titel: "milk" })).rejects.toThrow(column);
      await expect(db.rows("todos", {}, { orderBy: "-titel" })).rejects.toThrow(column);
      await expect(db.count("todos", { titel: "milk" })).rejects.toThrow(column);
      await expect(db.insert("todos", { titel: "milk" })).rejects.toThrow(column);
      await expect(db.rows("todo")).rejects.toThrow('there is no table "todo" (tables: todos); did you mean "todos"?');
      // Any other failure keeps the database's own words.
      await expect(db.insert("todos", [{ id: 1 }, { id: 1 }])).rejects.toThrow(/^UNIQUE constraint failed: todos\.id$/);
    } finally {
      await db.close();
    }
  } finally {
    await admin.close();
    await stop();
  }
});

/** A migrated database with a reset behind it, as a scenario finds it, and slicetest's handle to it. */
async function database(schema: string, use: (db: Db, url: string) => Promise<void>) {
  const { url, stop } = await sqliteEngine.startContainer("", false);
  const admin = await sqliteEngine.admin(url);
  try {
    await admin.create("a");
    const driver = await sqliteEngine.driver(admin.urlFor("a"));
    await driver.exec(schema);
    const db = await Db.connect(driver, admin.urlFor("a"), { schemas: ["public"], keep: [] });
    try {
      await db.reset();
      await use(db, admin.urlFor("a"));
    } finally {
      await db.close();
    }
  } finally {
    await admin.close();
    await stop();
  }
}

test("a reset empties the tables whatever the app's triggers do on delete, and leaves the triggers in place", async () => {
  const schema = `
    CREATE TABLE audit (id INTEGER PRIMARY KEY, note TEXT);
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE ledger (id INTEGER PRIMARY KEY);
    CREATE TRIGGER users_del AFTER DELETE ON users BEGIN INSERT INTO audit (note) VALUES ('deleted ' || old.name); END;
    CREATE TRIGGER ledger_keep BEFORE DELETE ON ledger BEGIN SELECT RAISE(ABORT, 'ledger is append only'); END;
  `;
  await database(schema, async (db) => {
    await db.insert("users", { name: "ada" });
    await db.insert("ledger", {});
    await db.reset();
    expect({ users: await db.count("users"), audit: await db.count("audit"), ledger: await db.count("ledger") }).toEqual({ users: 0, audit: 0, ledger: 0 });
    await db.insert("users", { name: "bob" });
    await db.query("DELETE FROM users");
    expect(await db.rows("audit")).toEqual([{ id: 1, note: "deleted bob" }]);
    await db.insert("ledger", {});
    await expect(db.query("DELETE FROM ledger")).rejects.toThrow("ledger is append only");
  });
});

test("a reset empties full-text and R-Tree tables and leaves their indexes working", async () => {
  const schema = `
    CREATE VIRTUAL TABLE plain USING fts5(body);
    CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT);
    CREATE VIRTUAL TABLE external USING fts5(body, content='docs', content_rowid='id');
    CREATE TRIGGER docs_ai AFTER INSERT ON docs BEGIN INSERT INTO external (rowid, body) VALUES (new.id, new.body); END;
    CREATE TRIGGER docs_ad AFTER DELETE ON docs BEGIN INSERT INTO external (external, rowid, body) VALUES ('delete', old.id, old.body); END;
    CREATE VIRTUAL TABLE contentless USING fts5(body, content='');
    CREATE VIRTUAL TABLE old USING fts4(body);
    CREATE VIRTUAL TABLE boxes USING rtree(id, min_x, max_x);
    CREATE VIRTUAL TABLE words USING fts5vocab(plain, row);
  `;
  await database(schema, async (db) => {
    const found = async (table: string, word: string) => (await db.query(`SELECT rowid FROM ${table} WHERE ${table} MATCH ?1`, [word])).length;
    const fill = async (word: string) => {
      await db.query("INSERT INTO plain (body) VALUES (?1)", [word]);
      await db.query("INSERT INTO docs (body) VALUES (?1)", [word]);
      await db.query("INSERT INTO contentless (body) VALUES (?1)", [word]);
      await db.query("INSERT INTO old (body) VALUES (?1)", [word]);
      await db.query("INSERT INTO boxes (min_x, max_x) VALUES (0, 1)");
    };
    await fill("before");
    await db.reset();
    await fill("after");
    for (const table of ["plain", "external", "contentless", "old"]) {
      expect([table, await found(table, "before"), await found(table, "after")]).toEqual([table, 0, 1]);
    }
    expect(await db.count("boxes")).toBe(1);
  });
});

test("db.changes() reports a full-text table's rows, not the tables SQLite keeps its index in", async () => {
  await database("CREATE VIRTUAL TABLE notes USING fts5(body);", async (db) => {
    await db.query("INSERT INTO notes (body) VALUES ('milk')");
    expect(await db.changes()).toEqual({ notes: { inserted: [{ body: "milk" }], updated: [], deleted: [] } });
  });
});

test("a write transaction left open fails the reset by name, and slicetest's connection stays as it was", async () => {
  await database("CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT);", async (db, url) => {
    const app = await sqliteEngine.driver(url);
    try {
      await db.insert("items", { body: "held" });
      await app.exec("BEGIN IMMEDIATE; INSERT INTO items (body) VALUES ('uncommitted')");
      setScenarioDeadline(Date.now(), 1000);
      await expect(db.reset()).rejects.toThrow("slicetest: couldn't reset the database: another connection still holds a lock");
      expect(await db.query("PRAGMA foreign_keys")).toEqual([{ foreign_keys: 1 }]);
      expect(await db.query("PRAGMA busy_timeout")).toEqual([{ timeout: 5000 }]);
      await app.exec("ROLLBACK");
      clearScenarioDeadline();
      await db.reset();
      expect(await db.count("items")).toBe(0);
    } finally {
      clearScenarioDeadline();
      await app.close();
    }
  });
});

test("a full-text index over a kept table still finds its rows after a reset, and a contentless FTS4 one is emptied", async () => {
  const { url, stop } = await sqliteEngine.startContainer("", false);
  const admin = await sqliteEngine.admin(url);
  try {
    await admin.create("a");
    const driver = await sqliteEngine.driver(admin.urlFor("a"));
    await driver.exec(`
      CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT);
      CREATE VIRTUAL TABLE external USING fts5(body, content='docs', content_rowid='id');
      CREATE VIRTUAL TABLE bare USING fts4(content="", body);
      INSERT INTO docs VALUES (1, 'hello');
      INSERT INTO external (rowid, body) VALUES (1, 'hello');
    `);
    const db = await Db.connect(driver, admin.urlFor("a"), { schemas: ["public"], keep: ["docs"] });
    try {
      const found = async (table: string, word: string) => (await db.query(`SELECT rowid FROM ${table} WHERE ${table} MATCH ?1`, [word])).length;
      await db.query("INSERT INTO bare (docid, body) VALUES (1, 'gone')");
      await db.reset();
      expect([await found("external", "hello"), await found("bare", "gone")]).toEqual([1, 0]);
      await db.query("INSERT INTO bare (docid, body) VALUES (1, 'again')");
      expect(await found("bare", "again")).toBe(1);
    } finally {
      await db.close();
    }
  } finally {
    await admin.close();
    await stop();
  }
});

test("a seed that waits for the app's write transaction fails the reset too", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-reset-seed-"));
  await writeFile(path.join(dir, "seed.sql"), "INSERT INTO items (body) VALUES ('seeded');");
  const { url, stop } = await sqliteEngine.startContainer("", false);
  const admin = await sqliteEngine.admin(url);
  try {
    await admin.create("a");
    const driver = await sqliteEngine.driver(admin.urlFor("a"));
    await driver.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT)");
    // Kept, so there is nothing to empty and the seed is what meets the lock.
    const db = await Db.connect(driver, admin.urlFor("a"), { schemas: ["public"], keep: ["items"], seedFiles: [path.join(dir, "seed.sql")] });
    const app = await sqliteEngine.driver(admin.urlFor("a"));
    try {
      await app.exec("BEGIN IMMEDIATE; INSERT INTO items (body) VALUES ('uncommitted')");
      setScenarioDeadline(Date.now(), 1000);
      await expect(db.reset()).rejects.toThrow("slicetest: couldn't reset the database: another connection still holds a lock");
      expect(await db.query("PRAGMA busy_timeout")).toEqual([{ timeout: 5000 }]);
      await app.exec("ROLLBACK");
      clearScenarioDeadline();
      await db.reset();
      expect(await db.count("items")).toBe(1);
    } finally {
      clearScenarioDeadline();
      await app.close();
      await db.close();
    }
  } finally {
    await admin.close();
    await stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("--mutate puts a deleted row back as it was, with its id, JSON and computed columns", async () => {
  await database("CREATE TABLE receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, qty INTEGER NOT NULL, total INTEGER GENERATED ALWAYS AS (qty * 2) STORED, doc TEXT)", async (db) => {
    const [stored] = await db.insert("receipts", { qty: 2, doc: JSON.stringify([{ sku: "a" }, "b"]) });
    const editor = rowEditor(db)!;
    await editor.remove("receipts", stored!);
    expect(await db.count("receipts")).toBe(0);
    await editor.add("receipts", stored!);
    expect(await db.rows("receipts")).toEqual([stored]);
    await editor.set("receipts", stored!, { qty: 3, doc: stored!.doc });
    expect(await db.rows("receipts")).toEqual([{ ...stored, qty: 3, total: 6 }]);
    await expect(editor.set("receipts", { ...stored, id: 99 }, { qty: 4 })).rejects.toThrow("no row");
  });
});
