import { expect, test } from "vitest";
import { interpolate, usesApp } from "../../src/environment/app.js";
import { connectionVars } from "../../src/database/connection.js";

test("replaces placeholders", () => {
  expect(interpolate("{{stub.slack}}/hook", { "stub.slack": "http://127.0.0.1:1" })).toBe("http://127.0.0.1:1/hook");
});

test("rejects unknown placeholders and lists the available ones", () => {
  expect(() => interpolate("{{stub.mail}}", { "app.port": "1" }, "app.command")).toThrow(
    "unknown placeholder {{stub.mail}} in app.command. Available: {{app.port}}",
  );
});

test("the database URL is also given in parts and as a JDBC URL", () => {
  expect(connectionVars("postgres", "postgres://test:p%40ss@127.0.0.1:5433/slicetest_w1?sslmode=disable")).toEqual({
    "db.host": "127.0.0.1",
    "db.port": "5433",
    "db.name": "slicetest_w1",
    "db.user": "test",
    "db.password": "p@ss",
    "db.jdbcUrl": "jdbc:postgresql://127.0.0.1:5433/slicetest_w1",
    "db.adoNet": "Host=127.0.0.1;Port=5433;Database=slicetest_w1;Username=test;Password=p@ss",
  });
  expect(connectionVars("mysql", "mysql://root:a%3Bb@localhost/app")["db.adoNet"]).toBe('Server=localhost;Port=3306;Database=app;User ID=root;Password="a;b"');
  expect(connectionVars("mysql", "mysql://root:x@localhost/app")["db.jdbcUrl"]).toBe("jdbc:mysql://localhost:3306/app");
  // SQL Server's URLs name the database in the query, as Go's go-mssqldb and Atlas read them.
  expect(connectionVars("mssql", "sqlserver://sa:a%3Bb@127.0.0.1:14330?database=slicetest_w1")).toEqual({
    "db.host": "127.0.0.1",
    "db.port": "14330",
    "db.name": "slicetest_w1",
    "db.user": "sa",
    "db.password": "a;b",
    "db.jdbcUrl": "jdbc:sqlserver://127.0.0.1:14330;databaseName=slicetest_w1;trustServerCertificate=true",
    "db.adoNet": 'Server=127.0.0.1,14330;Database=slicetest_w1;User Id=sa;Password="a;b";TrustServerCertificate=True',
  });
  expect(connectionVars("mssql", "sqlserver://sa:x@db")["db.port"]).toBe("1433");
  expect(connectionVars("mssql", "sqlserver://sa:x@db")["db.name"]).toBe("master");
  expect(connectionVars("sqlite", "sqlite:///tmp/a.db", "/tmp/a.db")).toEqual({ "db.jdbcUrl": "jdbc:sqlite:/tmp/a.db", "db.adoNet": "Data Source=/tmp/a.db" });
});

test("a service that names the app's URL or port in its command or environment starts after the app", () => {
  expect(usesApp({ command: "node web.mjs", env: { API_URL: "{{app.url}}" } })).toBe(true);
  expect(usesApp({ command: "vite --port {{service.web.port}} --proxy {{ app.port }}" })).toBe(true);
  expect(usesApp({ command: "node web.mjs", cwd: "{{app.port}}" })).toBe(false);
  expect(usesApp({ command: "node worker.mjs", env: { DATABASE_URL: "{{db.url}}", APPLICATION: "app.url" } })).toBe(false);
});
