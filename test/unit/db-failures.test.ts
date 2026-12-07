import path from "node:path";
import { expect, test } from "vitest";
import { resolveOptions } from "../../src/config/config.js";
import { maskPassword } from "../../src/database/connection.js";
import { Db } from "../../src/database/db.js";
import { startDatabase } from "../../src/database/provision.js";
import type { Driver } from "../../src/database/drivers/driver.js";

const options = (db: object) => resolveOptions({ app: { command: "node app.js" }, db } as never, process.cwd());

test("a db.url that can't be reached says so, names the setting and hides the password", async () => {
  const error = await startDatabase(options({ url: "postgres://app:s3cret@127.0.0.1:1/appdb" }), Promise.resolve()).catch((e: Error) => e.message);
  expect(error).toMatch(/^slicetest: cannot connect to postgres:\/\/app:\*\*\*@127\.0\.0\.1:1\/appdb, the database server in db\.url \(or SLICETEST_DATABASE_URL\): /);
  expect(error).toContain("ECONNREFUSED");
  expect(error).not.toContain("s3cret");
});

test("a db.seed file that is missing is named with the setting and its path", async () => {
  const file = path.join(process.cwd(), "no-such-seed.sql");
  const error = await Db.connect({} as Driver, "postgres://x", { schemas: ["public"], keep: [], seedFiles: [file] }).catch((e: Error) => e.message);
  expect(error).toBe(`slicetest: db.seed: cannot read ${file}: file not found`);
});

test.each([
  ["postgres://app:s3cret@h:5432/d", "postgres://app:***@h:5432/d"],
  // pg reads everything up to the last @ as the password.
  ["postgres://app:p@ss@h:5432/d", "postgres://app:***@h:5432/d"],
  ["postgres://app:p/w@h/d", "postgres://app:***@h/d"],
  ["mysql://root:pw@h/d?ssl=1", "mysql://root:***@h/d?ssl=1"],
  ["postgres://h/d?user=u&password=sec&sslmode=disable", "postgres://h/d?user=u&password=***&sslmode=disable"],
  ["postgres://h:5432/d", "postgres://h:5432/d"],
  ["postgres://:pw@h/d", "postgres://:***@h/d"],
])("the URL in a message has its password masked: %s", (url, masked) => {
  expect(maskPassword(url)).toBe(masked);
});
