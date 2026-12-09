// Whole runs of a generated project as the schema and the suite grow, and how often a run fails when
// repeated in random order. Uses the built CLI (npm run build). Writes results/<date>-suite.json.
// See README.md for what is and isn't measured.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const here = import.meta.dirname;
const repo = path.resolve(here, "../..");
const dist = path.resolve(process.env.DIST ?? path.join(repo, "dist"));
const resultsDir = path.resolve(process.env.SLICETEST_SCALE_RESULTS ?? path.join(here, "results"));
const TABLES = (process.env.TABLES ?? "10,100,500").split(",").map(Number);
const SCENARIOS = (process.env.SCENARIOS ?? "1,200").split(",").map(Number);
const WORKERS = (process.env.WORKERS ?? "1,4").split(",").map(Number);
const SHUFFLED = Number(process.env.SHUFFLED ?? 20);
// Scenarios per file. One per file would mostly measure app start-up: the app starts once per file (app.scope: file).
const PER_FILE = Number(process.env.PER_FILE ?? 20);
const ENGINE = process.env.ENGINE ?? "postgres";
// root: each scenario writes t0, which every table reaches, so every reset empties them all; leaf: only the last table.
const WRITES = process.env.WRITES ?? "root";
// Inside the repository, so the app finds `pg` in its node_modules. Ignored by git.
const work = path.join(here, ".work");

const APP = `import http from "node:http";
import pg from "pg";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const leaf = process.env.LEAF;
const root = process.env.WRITES === "root";
http.createServer(async (req, res) => {
  const send = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  try {
    if (req.method === "GET" && req.url === "/health") return send(200, { ok: true });
    if (req.method === "POST" && req.url === "/items") {
      let raw = "";
      for await (const c of req) raw += c;
      const { name } = JSON.parse(raw);
      const user = root ? (await pool.query("INSERT INTO t0 (name) VALUES ($1) RETURNING id", [name])).rows[0].id : 1;
      const { rows: [item] } = await pool.query(\`INSERT INTO \${leaf} (name) VALUES ($1) RETURNING id, name\`, [name]);
      return send(201, { ...item, user });
    }
    send(404, {});
  } catch (e) {
    send(500, { error: e.message });
  }
}).listen(Number(process.env.PORT), "127.0.0.1");
`;

/** The same tree of tables as reset.mjs (t0 is referenced by t1–t10, t1 by t11–t20, …), with int ids: pg returns bigint as a string. */
const schema = (n) =>
  Array.from({ length: n }, (_, i) => `CREATE TABLE t${i} (id SERIAL PRIMARY KEY, name VARCHAR(100) NOT NULL, created_at TIMESTAMP NULL${i ? `, parent_id INT REFERENCES t${Math.floor((i - 1) / 10)}(id)` : ""});`).join("\n");

// Each scenario writes a leaf (and the root, with WRITES=root), then checks that it sees only its own rows: ids start at 1 again.
const scenario = (i, leaf) => `  - name: item ${i}
    steps:
      - request: POST /items
        json: { name: item-${i} }
        expect: { status: 201, json: { id: 1, name: item-${i}, user: 1 } }
      - db: ${leaf}
        expect: { rows: [{ id: 1, name: item-${i} }] }
${WRITES === "root" ? `      - db: t0\n        expect: { rows: [{ id: 1, name: item-${i} }] }\n` : ""}`;

function project(tables, scenarios, workers) {
  const dir = path.join(work, `${tables}t-${scenarios}s-${workers}w`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.join(dir, "scenarios"), { recursive: true });
  const leaf = `t${tables - 1}`;
  writeFileSync(path.join(dir, "app.mjs"), APP);
  writeFileSync(path.join(dir, "schema.sql"), schema(tables));
  writeFileSync(
    path.join(dir, "slicetest.config.yaml"),
    `app:\n  command: node app.mjs\n  env: { PORT: "{{app.port}}", DATABASE_URL: "{{db.url}}", LEAF: ${leaf}, WRITES: ${WRITES} }\n  ready: { path: /health }\ndb:\n  engine: ${ENGINE}\n  migrate: { sql: schema.sql }\n  reuse: false\nworkers: ${workers}\n`,
  );
  for (let f = 0; f * PER_FILE < scenarios; f++) {
    const ids = Array.from({ length: Math.min(PER_FILE, scenarios - f * PER_FILE) }, (_, k) => f * PER_FILE + k);
    writeFileSync(path.join(dir, "scenarios", `f${String(f).padStart(3, "0")}.scenario.yaml`), `scenarios:\n${ids.map((i) => scenario(i, leaf)).join("")}`);
  }
  return dir;
}

function run(dir, extra = []) {
  const start = process.hrtime.bigint();
  const r = spawnSync(process.execPath, [path.join(dist, "cli.js"), "--config", path.join(dir, "slicetest.config.yaml"), "--reporter", "dot", ...extra], { cwd: dir, encoding: "utf8", env: { ...process.env, CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" } });
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}${r.error?.message ?? ""}`;
  const passed = Number(/(\d+) passed/.exec(out.match(/Tests\s+[^\n]*/)?.[0] ?? "")?.[1] ?? 0);
  return { ms: Math.round(ms), status: r.status, passed, tail: r.status === 0 ? undefined : out.slice(-2000) };
}

const results = {
  environment: {
    date: new Date().toISOString(),
    os: `${os.type()} ${os.release()} (${os.arch()})`,
    cpu: `${os.cpus()[0]?.model}, ${os.cpus().length} cores`,
    memoryGiB: Math.round(os.totalmem() / 2 ** 30),
    loadAverageAtStart: os.loadavg(),
    node: process.version,
    engine: ENGINE,
    scenariosPerFile: PER_FILE,
    writes: WRITES,
    database: process.env.SLICETEST_DATABASE_URL ? "SLICETEST_DATABASE_URL" : process.env.SLICETEST_DB_SERVER === "local" ? "local server" : "container (default image)",
    slicetest: JSON.parse(readFileSync(path.join(repo, "package.json"), "utf8")).version,
    build: process.env.DIST ? `DIST=${process.env.DIST}${process.env.LABEL ? ` (${process.env.LABEL})` : ""}` : "this checkout's dist/",
    runnerNote: "Other processes on the machine were not stopped. Wall time of the whole CLI process, startup and the database container included.",
  },
  runs: [],
  shuffled: undefined,
};

for (const tables of TABLES) {
  for (const workers of WORKERS) {
    const times = {};
    for (const scenarios of SCENARIOS) {
      const r = run(project(tables, scenarios, workers));
      times[scenarios] = r.ms;
      results.runs.push({ tables, workers, scenarios, ...r });
      console.log(`${String(tables).padStart(4)} tables, ${workers} worker(s), ${String(scenarios).padStart(4)} scenarios: ${r.ms} ms, exit ${r.status}, ${r.passed} passed`);
    }
    const [few, many] = [Math.min(...SCENARIOS), Math.max(...SCENARIOS)];
    if (many > few) {
      const per = (times[many] - times[few]) / (many - few);
      results.runs.push({ tables, workers, perScenarioMs: +per.toFixed(1), from: `(${many} scenarios - ${few}) / ${many - few}` });
      console.log(`  → about ${per.toFixed(1)} ms per added scenario`);
    }
  }
}

if (SHUFFLED > 0) {
  // The largest suite on the most workers, in a new random order each time.
  const [tables, scenarios, workers] = [Math.max(...TABLES), Math.max(...SCENARIOS), Math.max(...WORKERS)];
  const dir = project(tables, scenarios, workers);
  const runs = [];
  for (let i = 0; i < SHUFFLED; i++) {
    const seed = i + 1;
    const r = run(dir, ["--shuffle", "--seed", String(seed)]);
    runs.push({ seed, ...r });
    console.log(`shuffled run ${i + 1}/${SHUFFLED}: exit ${r.status}, ${r.passed}/${scenarios} passed, ${r.ms} ms`);
  }
  results.shuffled = { tables, scenarios, workers, runs: runs.length, failedRuns: runs.filter((r) => r.status !== 0 || r.passed !== scenarios).length, details: runs };
}

rmSync(work, { recursive: true, force: true });
mkdirSync(resultsDir, { recursive: true });
const file = path.join(resultsDir, `${results.environment.date.slice(0, 10)}-suite${process.env.LABEL ? `-${process.env.LABEL}` : ""}.json`);
writeFileSync(file, `${JSON.stringify(results, null, 2)}\n`);
console.log(`wrote ${path.relative(process.cwd(), file)}`);

if (process.env.SLICETEST_SCALE_CHECK === "1") {
  const failed = results.runs.filter((r) => "status" in r && (r.status !== 0 || r.passed !== r.scenarios));
  if (failed.length || results.shuffled?.failedRuns) {
    console.error(`${failed.length} measured run(s) and ${results.shuffled?.failedRuns ?? 0} shuffled run(s) failed`);
    process.exitCode = 1;
  }
}
