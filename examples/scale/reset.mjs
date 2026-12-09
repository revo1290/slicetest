// How long one reset between scenarios takes as the schema grows. Uses the built package (npm run build).
// Writes results/<date>-reset.json. See README.md for what is and isn't measured.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const here = import.meta.dirname;
const repo = path.resolve(here, "../..");
// DIST: another build to compare with, e.g. one of the commit before a change.
const dist = path.resolve(process.env.DIST ?? path.join(repo, "dist"));
const load = (file) => import(pathToFileURL(path.join(dist, file)).href);
const { Db } = await load("database/db.js");
const { findPostgres, startLocalPostgres } = await load("database/drivers/local-postgres.js");
const { postgres } = await load("database/drivers/postgres.js");
const TABLES = (process.env.TABLES ?? "10,100,500").split(",").map(Number);
const RESETS = Number(process.env.RESETS ?? 30);
const resultsDir = path.resolve(process.env.SLICETEST_SCALE_RESULTS ?? path.join(here, "results"));
const check = process.env.SLICETEST_SCALE_CHECK === "1";
const ENGINES = (process.env.ENGINES ?? "postgres-container,postgres-local,mysql,sqlite").split(",");

/**
 * T tables, each referencing one of the tables before it with ten children each (t1–t10 reference t0,
 * t11–t20 reference t1, …): the root is like `users`, which most tables reach, and the last table is a leaf.
 */
function schema(engine, n) {
  const serial = engine === "mysql" ? "INT AUTO_INCREMENT PRIMARY KEY" : engine === "sqlite" ? "INTEGER PRIMARY KEY AUTOINCREMENT" : "BIGSERIAL PRIMARY KEY";
  const ref = engine === "postgres" ? "BIGINT" : "INT";
  return Array.from({ length: n }, (_, i) => {
    const fk = i === 0 ? "" : `, parent_id ${ref} REFERENCES t${Math.floor((i - 1) / 10)}(id)`;
    return `CREATE TABLE t${i} (id ${serial}, name VARCHAR(100) NOT NULL, created_at TIMESTAMP NULL${fk})`;
  });
}

const stats = (ms) => {
  const s = [...ms].sort((a, b) => a - b);
  const at = (q) => s[Math.min(s.length - 1, Math.floor(q * s.length))];
  return { median: +at(0.5).toFixed(2), p95: +at(0.95).toFixed(2), min: +s[0].toFixed(2), max: +s.at(-1).toFixed(2) };
};

async function server(kind) {
  if (kind === "postgres-container") return { engine: postgres, family: "postgres", ...(await postgres.startContainer(postgres.defaultImage, false)), version: postgres.defaultImage };
  if (kind === "postgres-local") {
    const install = await findPostgres();
    if (!install) throw new Error("no PostgreSQL installed on this machine");
    const s = await startLocalPostgres(install, false);
    return { engine: postgres, family: "postgres", url: s.url, stop: s.stop, version: `local ${install.major} (${install.bin})` };
  }
  if (kind === "mysql") {
    const { mysqlEngine } = await load("database/drivers/mysql.js");
    return { engine: mysqlEngine, family: "mysql", ...(await mysqlEngine.startContainer(mysqlEngine.defaultImage, false)), version: mysqlEngine.defaultImage };
  }
  const { sqliteEngine } = await load("database/drivers/sqlite.js");
  const s = await sqliteEngine.startContainer("", false);
  return { engine: sqliteEngine, family: "sqlite", url: `${s.url.replace(/\/?$/, "")}/bench.db`, stop: s.stop, version: `node:sqlite (Node ${process.versions.node})` };
}

/** A fresh database per table count: the template a run clones from holds only the schema. */
async function database(s, n) {
  if (s.family === "sqlite") return s.url.replace(/bench\.db$/, `bench${n}.db`);
  const admin = await s.engine.driver(s.url);
  const name = `scale_${n}`;
  await admin.exec(s.family === "mysql" ? `DROP DATABASE IF EXISTS ${name}; CREATE DATABASE ${name}` : `DROP DATABASE IF EXISTS ${name}`);
  if (s.family === "postgres") await admin.exec(`CREATE DATABASE ${name}`);
  await admin.close?.();
  const url = new URL(s.url);
  url.pathname = `/${name}`;
  return url.toString();
}

async function measure(kind) {
  const s = await server(kind);
  const rows = [];
  try {
    for (const n of TABLES) {
      const url = await database(s, n);
      const driver = await s.engine.driver(url);
      for (const stmt of schema(s.family, n)) await driver.exec(stmt);
      const db = await Db.connect(driver, url, { schemas: ["public"], keep: [] });
      await db.reset();
      // A scenario that wrote nothing, one row in a leaf table, and one row in the root.
      for (const written of ["none", "leaf", "root"]) {
        const ms = [];
        for (let i = 0; i < RESETS; i++) {
          if (written !== "none") await driver.query(`INSERT INTO t${written === "root" ? 0 : n - 1} (name) VALUES ('x')`);
          const start = process.hrtime.bigint();
          await db.reset();
          ms.push(Number(process.hrtime.bigint() - start) / 1e6);
        }
        rows.push({ engine: kind, tables: n, written, resets: RESETS, ms: stats(ms) });
        console.log(`${kind.padEnd(20)} ${String(n).padStart(4)} tables, ${written.padEnd(4)} written: median ${stats(ms).median} ms, p95 ${stats(ms).p95} ms`);
      }
      await driver.close?.();
    }
  } finally {
    await s.stop();
  }
  return { version: s.version, rows };
}

const results = { environment: {
  date: new Date().toISOString(),
  os: `${os.type()} ${os.release()} (${os.arch()})`,
  cpu: `${os.cpus()[0]?.model}, ${os.cpus().length} cores`,
  memoryGiB: Math.round(os.totalmem() / 2 ** 30),
  loadAverageAtStart: os.loadavg(),
  node: process.version,
  slicetest: JSON.parse(readFileSync(path.join(repo, "package.json"), "utf8")).version,
  build: process.env.DIST ? `DIST=${process.env.DIST}${process.env.LABEL ? ` (${process.env.LABEL})` : ""}` : "this checkout's dist/",
  runnerNote: "Other processes on the machine were not stopped.",
}, engines: {} };
for (const kind of ENGINES) {
  try {
    results.engines[kind] = await measure(kind);
  } catch (e) {
    results.engines[kind] = { skipped: e.message };
    console.log(`${kind}: skipped: ${e.message}`);
  }
}
mkdirSync(resultsDir, { recursive: true });
const file = path.join(resultsDir, `${results.environment.date.slice(0, 10)}-reset${process.env.LABEL ? `-${process.env.LABEL}` : ""}.json`);
writeFileSync(file, `${JSON.stringify(results, null, 2)}\n`);
console.log(`wrote ${path.relative(process.cwd(), file)}`);

if (check) {
  for (const [kind, result] of Object.entries(results.engines)) {
    if (!kind.startsWith("postgres")) continue;
    const medians = Object.fromEntries((result.rows ?? []).filter((r) => r.tables === 500).map((r) => [r.written, r.ms.median]));
    const { none, leaf, root } = medians;
    if (![none, leaf, root].every(Number.isFinite)) {
      console.error(`${kind}: missing 500-table measurements (${result.skipped ?? "expected none, leaf and root writes"})`);
      process.exitCode = 1;
      continue;
    }
    const limit = root * 0.5 + 25;
    if (Math.max(none, leaf) > limit) {
      console.error(`${kind}: selective reset median exceeds ${limit.toFixed(1)} ms (none ${none}, leaf ${leaf}, root ${root})`);
      process.exitCode = 1;
    }
  }
}
