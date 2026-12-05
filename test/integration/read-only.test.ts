import { expect, test } from "vitest";
import { Db } from "../../src/database/db.js";
import type { Driver } from "../../src/database/drivers/driver.js";

const ran: string[] = [];
const connect = () => Db.connect({ readOnly: async (sql: string) => (ran.push(sql), []) } as unknown as Driver, "", { schemas: [], keep: [] });

test("readOnly passes on SQL that starts by reading, after comments and parentheses", async () => {
  const db = await connect();
  for (const sql of ["select 1", "  -- why\n/* and */ (SELECT 1)", "WITH a AS (SELECT 1) SELECT * FROM a", "/* a ** b */ explain select 1"]) await db.readOnly(sql);
  expect(ran).toHaveLength(4);
});

// The SQL comes from an agent: a pattern that backtracks over its comments would hang the session.
test("readOnly refuses a write behind many comments at once", { timeout: 2_000 }, async () => {
  const db = await connect();
  await expect(db.readOnly(`${"/**/".repeat(40)} delete from users`)).rejects.toThrow(/only a query that reads/);
  await expect(db.readOnly(`${"--\n".repeat(5_000)}${" ".repeat(50_000)}delete from users`)).rejects.toThrow(/only a query that reads/);
});
