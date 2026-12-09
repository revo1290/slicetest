// The {{…}} names scenarios and app.env use: renaming one fails every file that mentions it (docs/stability.md).
import { expect, test } from "vitest";
import { connectionVars } from "../../src/database/connection.js";
import { interpolate, resetSequence } from "../../src/scenario-yaml/interpolate.js";

test("a Postgres, MySQL or SQL Server database gives these db.* placeholders", () => {
  for (const engine of ["postgres", "mysql", "mssql"]) {
    expect(Object.keys(connectionVars(engine, `${engine}://u:p@127.0.0.1:5000/app`)).sort(), engine).toEqual(["db.adoNet", "db.host", "db.jdbcUrl", "db.name", "db.password", "db.port", "db.user"]);
  }
});

test("a SQLite database gives the JDBC and ADO.NET forms of its path", () => {
  expect(Object.keys(connectionVars("sqlite", "file:/tmp/x.db", "/tmp/x.db")).sort()).toEqual(["db.adoNet", "db.jdbcUrl"]);
});

test("the built-in values are there, the time ones with an offset", () => {
  resetSequence();
  const out = interpolate({ uuid: "{{$uuid}}", first: "{{$seq}}", second: "{{$seq}}", now: "{{$now}}", later: "{{$now+1d}}", today: "{{$today}}", ts: "{{$timestamp-30m}}", ms: "{{$timestampMs}}", env: "{{env.PATH}}" }, {}) as Record<string, unknown>;
  expect(out.uuid).toMatch(/^[0-9a-f-]{36}$/);
  expect([out.first, out.second]).toEqual([1, 2]);
  expect(out.now).toMatch(/^\d{4}-\d\d-\d\dT/);
  expect(Date.parse(out.later as string) - Date.parse(out.now as string)).toBeGreaterThan(86_000_000);
  expect(out.today).toMatch(/^\d{4}-\d\d-\d\d$/);
  expect(typeof out.ts).toBe("number");
  expect(typeof out.ms).toBe("number");
  expect(out.env).toBe(process.env.PATH);
});

test("a name that isn't defined says what is", () => {
  expect(() => interpolate("{{nope}}", { app: { port: 1 } })).toThrow(/unknown variable \{\{nope\}\}\. Defined so far: app/);
});
