import { existsSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { Db } from "../../src/database/db.js";
import { sqliteEngine, sqlitePath } from "../../src/database/drivers/sqlite.js";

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
