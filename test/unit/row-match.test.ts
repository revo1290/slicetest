import { expect, test } from "vitest";
import { Db } from "../../src/database/db.js";
import "../../src/assertions/matchers.js";

const holding = (rows: object[]) => Object.assign(Object.create(Db.prototype), { count: async () => rows.length, rows: async () => rows }) as Db;

test("a failing toHaveRow shows the rows that are there, also under .not", async () => {
  const db = holding([{ id: 1, name: "ada" }]);
  await expect(expect(db).not.toHaveRow("users")).rejects.toThrow('expected users not to have a row matching Object {}, found 1\nFirst rows in users:\n  {"id":1,"name":"ada"}');
  await expect(expect(db).not.toHaveRow("users", {}, 1)).rejects.toThrow("First rows in users:");
  await expect(expect(db).toHaveRow("users", {}, 2)).rejects.toThrow("First rows in users:");
  await expect(expect(holding([])).toHaveRow("users")).rejects.toThrow("found 0\nusers is empty");
  await expect(expect(holding([])).not.toHaveRow("users", {}, 0)).rejects.toThrow("found 0\nusers is empty");
});

test("a failing .not.toHaveRow shows the rows that matched, not whichever come first", async () => {
  const db = Object.assign(Object.create(Db.prototype), {
    count: async () => 1,
    rows: async (_: string, where: object) => (Object.keys(where).length ? [{ id: 9, name: "bob" }] : [{ id: 1, name: "ada" }]),
  }) as Db;
  await expect(expect(db).not.toHaveRow("users", { name: "bob" })).rejects.toThrow('Matching rows in users:\n  {"id":9,"name":"bob"}');
});
