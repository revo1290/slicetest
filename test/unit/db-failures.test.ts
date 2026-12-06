import path from "node:path";
import { expect, test } from "vitest";
import { resolveOptions } from "../../src/config/config.js";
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
