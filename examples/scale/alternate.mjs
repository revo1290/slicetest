// The case a selective reset can't shorten: the scenario wrote the root table, which every table reaches,
// so everything is truncated either way. Runs the truncate of two builds alternately on the same database,
// so the disk's state and the machine's load are the same for both. Writes results/<date>-alternate.json.
// BEFORE=<dist of the earlier build> is required; AFTER defaults to this checkout's dist/.
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const here = import.meta.dirname;
const repo = path.resolve(here, "../..");
if (!process.env.BEFORE) throw new Error("set BEFORE to the dist/ of the build to compare with");
const builds = { before: path.resolve(process.env.BEFORE), after: path.resolve(process.env.AFTER ?? path.join(repo, "dist")) };
const TABLES = (process.env.TABLES ?? "10,100,500").split(",").map(Number);
const ROUNDS = Number(process.env.ROUNDS ?? 20);
const load = (dist, file) => import(pathToFileURL(path.join(dist, file)).href);

const { postgres } = await load(builds.after, "database/drivers/postgres.js");
const { postgres: older } = await load(builds.before, "database/drivers/postgres.js");
const median = (a) => +[...a].sort((x, y) => x - y)[Math.floor(a.length / 2)].toFixed(2);
const server = await postgres.startContainer(postgres.defaultImage, false);
const rows = [];
try {
  for (const n of TABLES) {
    const admin = await postgres.driver(server.url);
    await admin.exec(`CREATE DATABASE alt_${n}`);
    await admin.close();
    const url = new URL(server.url);
    url.pathname = `/alt_${n}`;
    const drivers = { before: await older.driver(url.toString()), after: await postgres.driver(url.toString()) };
    for (let i = 0; i < n; i++) {
      await drivers.after.exec(`CREATE TABLE t${i} (id BIGSERIAL PRIMARY KEY, name VARCHAR(100) NOT NULL${i ? `, parent_id BIGINT REFERENCES t${Math.floor((i - 1) / 10)}(id)` : ""})`);
    }
    const tables = await drivers.after.listTables(["public"], []);
    const ms = { before: [], after: [] };
    for (let r = 0; r < ROUNDS; r++) {
      for (const build of ["before", "after"]) {
        await drivers.after.query("INSERT INTO t0 (name) VALUES ('x')");
        const start = process.hrtime.bigint();
        await drivers[build].truncate(tables);
        ms[build].push(Number(process.hrtime.bigint() - start) / 1e6);
      }
    }
    rows.push({ tables: n, written: "root", rounds: ROUNDS, beforeMedianMs: median(ms.before), afterMedianMs: median(ms.after) });
    console.log(`${String(n).padStart(4)} tables, root written: before ${median(ms.before)} ms, after ${median(ms.after)} ms (median of ${ROUNDS}, alternating)`);
    await drivers.before.close();
    await drivers.after.close();
  }
} finally {
  await server.stop();
}
const date = new Date().toISOString();
mkdirSync(path.join(here, "results"), { recursive: true });
const file = path.join(here, "results", `${date.slice(0, 10)}-alternate.json`);
writeFileSync(
  file,
  `${JSON.stringify({ environment: { date, os: `${os.type()} ${os.release()} (${os.arch()})`, cpu: `${os.cpus()[0]?.model}, ${os.cpus().length} cores`, node: process.version, image: postgres.defaultImage, builds }, rows }, null, 2)}\n`,
);
console.log(`wrote ${path.relative(process.cwd(), file)}`);
