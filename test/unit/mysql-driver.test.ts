import { expect, test } from "vitest";
import { keyRetrievalFor } from "../../src/database/drivers/mysql.js";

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
