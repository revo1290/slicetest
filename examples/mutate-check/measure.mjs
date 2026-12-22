// Does `--mutate` say the same as the bug itself? Each bug below is written into a copy of
// ../node-api/server.mjs, the scenarios run against it, and the outcome is compared with what
// `--mutate` said about that bug on the unchanged app. Needs `npm run build` first.
//   node examples/mutate-check/measure.mjs
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const here = import.meta.dirname;
const cli = path.join(here, "../../dist/cli.js");
const source = readFileSync(path.join(here, "../node-api/server.mjs"), "utf8");

const CREATED = "return send(res, 201, { id: Number(rows[0].id) });";
const NOTIFY = "await notifySlack(`新しい投票: ${title}（${a} vs ${b}）`);";
const VALUES = "[title, a, b],\n      );";
const [created, read, voted, slack] = ["POST /polls → 201", "GET /polls/:id → 200", "POST /polls/:id/votes → 204", "slack: POST /hook"];

/** [where `--mutate` lists it, how its line starts, the name on that line if it lists several, the bug: code and its replacement] */
const BUGS = [
  [created, "answers 500", undefined, CREATED, CREATED.replace("201", "500")],
  [created, "leaves … out of the response", "id", CREATED, "return send(res, 201, {});"],
  [created, "answers another", "id", CREATED, CREATED.replace("rows[0].id)", "rows[0].id) + 1")],
  [created, "doesn't store the new polls row", undefined, '"COMMIT"', '"ROLLBACK"'],
  [created, "stores another", "title", VALUES, VALUES.replace("title", 'title + "x"')],
  [created, "stores another", "option_a", VALUES, VALUES.replace(" a,", ' a + "x",')],
  [slack, "never makes the call", undefined, NOTIFY, ""],
  [slack, "makes the call twice", undefined, NOTIFY, NOTIFY + NOTIFY],
  [slack, "sends another", "text", "JSON.stringify({ text })", 'JSON.stringify({ text: text + "x" })'],
  [read, "answers 500", undefined, "return send(res, 200, {\n      id", "return send(res, 500, {\n      id"],
  [read, "leaves … out of the response", "id", "      id: Number(p.id),\n", ""],
  [read, "answers another", "id", "id: Number(p.id)", "id: Number(p.id) + 1"],
  [read, "answers another", "title", "title: p.title", 'title: p.title + "x"'],
  [read, "answers another", "options.b", "b: p.option_b", 'b: p.option_b + "x"'],
  [read, "answers another", "votes.a", "a: Number(p.a_votes)", "a: Number(p.a_votes) + 1"],
  [voted, "answers 500", undefined, "rowCount ? 204", "rowCount ? 500"],
  [voted, "doesn't store the new votes row", undefined, "INSERT INTO votes (poll_id, choice) SELECT id, $2 FROM polls WHERE id = $1", "SELECT $2::text FROM polls WHERE id = $1"],
  [voted, "stores another", "choice", "[m[1], choice]", '[m[1], choice === "a" ? "b" : "a"]'],
  ["POST /polls → 400", "answers 200", undefined, "return send(res, 400, { error: \"title", "return send(res, 200, { error: \"title"],
  ["GET /polls/:id → 404", "answers 200", undefined, "if (rows.length === 0) return send(res, 404", "if (rows.length === 0) return send(res, 200"],
];

const suites = { "polls.scenario.yaml": "../scenarios/polls.scenario.yaml", "thin.scenario.yaml": "thin.scenario.yaml" };

/** Runs a suite against `code` in a directory of its own (inside the repository, so the app finds `pg`). */
async function run(suite, code, args = []) {
  const dir = mkdtempSync(path.join(here, ".run-"));
  try {
    writeFileSync(path.join(dir, "server.mjs"), code);
    writeFileSync(path.join(dir, "suite.scenario.yaml"), readFileSync(path.join(here, suites[suite]), "utf8").replaceAll("../openapi.yaml", "../../openapi.yaml"));
    // No OpenAPI specs: they catch some of the bugs on their own, and this is about the scenarios.
    const config = readFileSync(path.join(here, "../slicetest.config.yaml"), "utf8")
      .replace("node node-api/server.mjs", "node server.mjs").replace("migrations/", "../../migrations/").replace("seed: seed.sql", "seed: ../../seed.sql")
      .replace(/^openapi:.*$/m, "").replace("{ name: slack, openapi: slack.openapi.yaml }", "slack");
    writeFileSync(path.join(dir, "slicetest.config.yaml"), config);
    const child = spawn(process.execPath, [cli, ...args], { cwd: dir, env: { ...process.env, NO_COLOR: "1" } });
    let out = "";
    for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (out += d));
    const code_ = await new Promise((resolve) => child.on("close", resolve));
    const tests = /Tests\s.*?(?:(\d+) failed)?[ |]*(?:(\d+) passed)/.exec(out);
    if (!tests) throw new Error(`the scenarios didn't run:\n${out.slice(-3000)}`);
    return { failed: code_ !== 0, out };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Whether `--mutate` listed the bug as one that nothing notices. */
function listed(out, place, line, name) {
  const lines = out.split(`\n${place}\n`)[1]?.split("\n\n")[0].split("\n").filter((l) => l.startsWith("  ✗ ")).map((l) => l.slice(4)) ?? [];
  const names = (l, before, after = "") => l.slice(before.length, l.length - after.length).replace(/ in \w+$/, "").trim().split(", ");
  const [before, after = ""] = line.split("…");
  // A field that can be left out can have another value too, and is listed once.
  const missing = (l) => l.startsWith("leaves ") && l.endsWith(" out of the response") && names(l, "leaves ", " out of the response").includes(name);
  if (line === "answers another") return lines.some((l) => missing(l) || (l.startsWith(line) && names(l, line).includes(name)));
  return lines.some((l) => l.startsWith(before) && l.endsWith(after) && (!name || names(l, before, after).includes(name)));
}

// Timed first and one at a time, with nothing else running.
const RUNS = Number(process.env.RUNS ?? 5);
const timed = { plain: [], mutate: [] };
await run("polls.scenario.yaml", source);
for (let i = 0; i < RUNS; i++) {
  for (const kind of ["plain", "mutate"]) {
    const start = performance.now();
    await run("polls.scenario.yaml", source, kind === "mutate" ? ["--mutate"] : []);
    timed[kind].push(Math.round(performance.now() - start));
  }
}
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];

const rows = [];
const jobs = [];
const said = Object.fromEntries(await Promise.all(Object.keys(suites).map(async (s) => [s, (await run(s, source, ["--mutate"])).out])));
for (const suite of Object.keys(suites)) {
  for (const [place, line, name, from, to] of BUGS) {
    if (source.split(from).length !== 2) throw new Error(`"${from}" is not once in server.mjs`);
    jobs.push(async () => {
      const { failed } = await run(suite, source.replace(from, () => to));
      rows.push({ suite, bug: `${place}: ${line.replace("…", name)}${line.includes("…") || !name ? "" : ` ${name}`}`, mutate: listed(said[suite], place, line, name) ? "missed" : "noticed", real: failed ? "noticed" : "missed" });
    });
  }
}
await Promise.all(Array.from({ length: 3 }, async () => {
  for (let job; (job = jobs.shift()); ) await job();
}));

rows.sort((a, b) => a.suite.localeCompare(b.suite) || a.bug.localeCompare(b.bug));
const agree = rows.filter((r) => r.mutate === r.real).length;
const scores = Object.entries(said).map(([suite, out]) => ({ suite, score: /the scenarios notice (.*?\))/.exec(out)?.[1] }));
console.table(rows);
console.log(scores, `${agree} of ${rows.length} agree`);
console.log(`polls.scenario.yaml, median of ${RUNS}: ${median(timed.plain)} ms, with --mutate ${median(timed.mutate)} ms`);

const at = new Date().toISOString();
const machine = { platform: `${os.platform()} ${os.arch()}`, cpu: os.cpus()[0]?.model, cores: os.cpus().length, node: process.version };
mkdirSync(path.join(here, "results"), { recursive: true });
const file = path.join(here, "results", `${at.slice(0, 10)}-measure.json`);
writeFileSync(file, `${JSON.stringify({ at, machine, agree, total: rows.length, scores, wallMs: timed, rows }, null, 2)}\n`);
console.log(`wrote ${path.relative(process.cwd(), file)}`);
