// The loop an agent runs with `slicetest session`, on a copy of examples/node-api: a change that writes a
// stray vote and notifies Slack twice (faults M2 and M4 of examples/comparison), seen in the first report,
// fixed, saved as a scenario, and that scenario failing when the mistake comes back.
// Run `npm run build` first. Writes a log of every command and its output to stdout.
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const repo = path.join(import.meta.dirname, "../..");
const examples = path.join(repo, "examples");
const cli = path.join(repo, "dist/cli.js");

// Outside the repository, so git's ignore rules don't hide the edits from the session.
const work = await mkdtemp(path.join(os.tmpdir(), "slicetest-agent-loop-"));
const app = path.join(work, "server.mjs");
const original = await readFile(path.join(examples, "node-api/server.mjs"), "utf8");
const notify = "      await notifySlack(`新しい投票: ${title}（${a} vs ${b}）`);\n";
if (!original.includes(notify)) throw new Error("examples/node-api/server.mjs changed; update the mistake in demo.mjs");
const mistaken = original.replace(
  notify,
  `${notify}      await client.query("INSERT INTO votes (poll_id, choice) VALUES ($1, 'a')", [rows[0].id]);\n${notify}`,
);
for (const f of ["migrations/20260929000000_init.sql", "seed.sql", "slack.openapi.yaml"]) {
  await mkdir(path.dirname(path.join(work, f)), { recursive: true });
  await copyFile(path.join(examples, f), path.join(work, f));
}
await symlink(path.join(repo, "node_modules"), path.join(work, "node_modules"), "junction");
await writeFile(
  path.join(work, "slicetest.config.yaml"),
  `app:
  command: node server.mjs
  env: { PORT: "{{app.port}}", DATABASE_URL: "{{db.url}}", SLACK_WEBHOOK_URL: "{{stub.slack}}/hook" }
  ready: { path: /health }
db:
  migrate: { sql: migrations/20260929000000_init.sql }
  seed: seed.sql
  queries: true
stubs:
  - { name: slack, openapi: slack.openapi.yaml }
`,
);

const config = path.join(work, "slicetest.config.yaml");
async function slicetest(args, { fails = false } = {}) {
  const started = performance.now();
  let out;
  try {
    const r = await exec(process.execPath, [cli, ...args, "--config", config], { cwd: work, timeout: 300_000 });
    out = r.stdout + r.stderr;
    if (fails) throw new Error(`expected \`slicetest ${args.join(" ")}\` to fail:\n${out}`);
  } catch (e) {
    if (!fails || e.code === undefined) throw e;
    out = `${e.stdout}${e.stderr}`;
  }
  const ms = Math.round(performance.now() - started);
  console.log(`$ npx slicetest ${args.map((a) => (/[\s{"']/.test(a) ? `'${a}'` : a)).join(" ")}   # ${ms} ms\n${out.replace(/\x1b\[[0-9;]*m/g, "").trimEnd()}\n`);
  return out;
}
const check = (cond, what) => {
  if (!cond) throw new Error(`demo: ${what}`);
};
const poll = JSON.stringify({ title: "Dogs or cats?", a: "Dogs", b: "Cats" });

let running = false;
try {
  await writeFile(app, mistaken);
  console.log("# 1. The change under test is in place (a stray vote, Slack twice). Start a session.\n");
  await slicetest(["session", "start"]);
  running = true;
  await slicetest(["session", "stub", "slack", "POST", "/hook", "--status", "200", "--body", "ok"]);
  const first = await slicetest(["session", "request", "POST", "/polls", "--json", poll]);
  check(first.includes("votes: 1 inserted") && (first.match(/slack: POST \/hook → 200/g) ?? []).length === 2, "the first report shows the stray vote and both Slack calls");

  console.log("# 2. The report shows both mistakes. Fix the code and send the request again.\n");
  await writeFile(app, original);
  const second = await slicetest(["session", "request", "POST", "/polls", "--json", poll]);
  check(second.includes("server.mjs changed; restarted the app") && !second.includes("votes:") && (second.match(/slack: POST \/hook → 200/g) ?? []).length === 1, "after the fix: the app restarted, no vote, one Slack call");

  console.log("# 3. Right now. From a clean database, do it once more and save it.\n");
  await slicetest(["session", "reset"]);
  await slicetest(["session", "stub", "slack", "POST", "/hook", "--status", "200", "--body", "ok"]);
  await slicetest(["session", "request", "POST", "/polls", "--json", poll]);
  await slicetest(["session", "save", "polls-create"]);
  console.log(`--- scenarios/polls-create.scenario.yaml ---\n${await readFile(path.join(work, "scenarios/polls-create.scenario.yaml"), "utf8")}`);
} finally {
  if (running) await slicetest(["session", "stop"]);
}

console.log("# 4. An ordinary scenario from now on: it passes, and fails when the mistake comes back.\n");
await slicetest(["scenarios/polls-create.scenario.yaml"]);
await writeFile(app, mistaken);
const regressed = await slicetest(["scenarios/polls-create.scenario.yaml"], { fails: true });
check(/votes/.test(regressed), "the saved scenario names the stray vote");
await rm(work, { recursive: true, force: true });
console.log("demo: the session showed both mistakes, and the saved scenario catches them");
