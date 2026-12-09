import { expect, test } from "vitest";
import { batches, checkAsIn, mssqlConfig } from "../../src/database/drivers/mssql.js";
import { valueFor } from "../../src/database/factory.js";

test("a script is split into batches at GO lines, as sqlcmd and EF Core's scripts write them", () => {
  expect(batches("CREATE SCHEMA a;\nGO\nCREATE TABLE a.t (id int);\n  go  \nSELECT 1 -- GO here is text\nGO -- done\n")).toEqual(["CREATE SCHEMA a;", "CREATE TABLE a.t (id int);", "SELECT 1 -- GO here is text"]);
  expect(batches("SELECT 'GOOD'")).toEqual(["SELECT 'GOOD'"]);
  expect(batches("GO\n-- only a comment\nGO")).toEqual([]);
});

test("a CHECK SQL Server rewrote as ORs reads as the IN list it was written as", () => {
  expect(checkAsIn("([status]='closed' OR [status]='open')")).toBe("status IN ('closed', 'open')");
  expect(checkAsIn("([kind]=N'it''s' OR [kind]=N'b')")).toBe("kind IN ('it''s', 'b')");
  expect(checkAsIn("([a]='x' OR [b]='y')")).toBe("([a]='x' OR [b]='y')");
  expect(checkAsIn("([qty]>(0))")).toBe("([qty]>(0))");
});

test("a sqlserver:// URL names the database in its query, and TLS is off unless asked for", () => {
  expect(mssqlConfig("sqlserver://sa:p%40ss@127.0.0.1:14330?database=app")).toMatchObject({ server: "127.0.0.1", port: 14330, user: "sa", password: "p@ss", database: "app", options: { encrypt: false, trustServerCertificate: true } });
  expect(mssqlConfig("mssql://sa:x@db.internal?encrypt=true&trustServerCertificate=false")).toMatchObject({ port: 1433, database: "master", options: { encrypt: true, trustServerCertificate: false } });
});

test("db.make knows SQL Server's own types", () => {
  const col = (type: string) => ({ name: "c", type, nullable: false, hasDefault: false });
  expect(valueFor("t", col("bit"), 1)).toBe(false);
  expect(valueFor("t", col("uniqueidentifier"), 2)).toBe("00000000-0000-4000-8000-000000000002");
  expect(valueFor("t", col("smalldatetime"), 1)).toBe("2026-01-01 00:00:01");
  expect(valueFor("t", col("datetimeoffset"), 1)).toBe("2026-01-01 00:00:01");
  expect(valueFor("t", col("nvarchar(20)"), 3)).toBe("c-3");
  expect(valueFor("t", col("decimal(10,2)"), 4)).toBe(4);
});
