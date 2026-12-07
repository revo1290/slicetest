import { expect, test } from "vitest";
import { isMariaDb, keyRetrievalFor } from "../../src/database/drivers/mysql.js";

test("mysql2 may fetch the server's RSA key only from this machine, where the container slicetest started answers", () => {
  for (const host of ["127.0.0.1", "localhost", "[::1]", "127.0.0.2"]) {
    expect(keyRetrievalFor(`mysql://root:pw@${host}:3306/test`), host).toEqual({ allowPublicKeyRetrieval: true });
  }
});

test("a database elsewhere keeps mysql2's default, and a URL that chose its own protection is left alone", () => {
  expect(keyRetrievalFor("mysql://root:pw@db.example.com:3306/test")).toEqual({});
  expect(keyRetrievalFor("mysql://root:pw@10.0.0.5:3306/test")).toEqual({});
  expect(keyRetrievalFor("mysql://root:pw@127.0.0.1:3306/test?ssl=%7B%7D")).toEqual({});
  expect(keyRetrievalFor("mysql://root:pw@127.0.0.1:3306/test?allowPublicKeyRetrieval=false")).toEqual({});
  expect(keyRetrievalFor("not a url")).toEqual({});
});

// information_schema_stats_expiry exists only in MySQL 8; sending it to MariaDB failed every reset.
test("MariaDB is told apart from MySQL by the version the server reports", () => {
  expect(isMariaDb("10.11.14-MariaDB-0ubuntu0.24.04.1")).toBe(true);
  expect(isMariaDb("11.4.5-MariaDB-ubu2404")).toBe(true);
  expect(isMariaDb("5.5.5-10.6.12-MariaDB-1:10.6.12+maria~ubu2004")).toBe(true);
  expect(isMariaDb("9.7.0")).toBe(false);
  expect(isMariaDb("8.4.3")).toBe(false);
  expect(isMariaDb("")).toBe(false);
});
