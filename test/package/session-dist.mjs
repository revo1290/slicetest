// `slicetest session` end to end, against dist/: start it in the background, send requests and read
// their reports, save them as a scenario, stop it, and replay the scenario with `slicetest`.
import { execFile } from "node:child_process";
import { access, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { Ajv2020 } from "ajv/dist/2020.js";

const exec = promisify(execFile);
const root = path.join(import.meta.dirname, "../..");
const cli = path.join(root, "dist/cli.js");
const config = path.join(root, "test/fixtures/record/slicetest.config.yaml");
const cache = path.join(path.dirname(config), "node_modules/.cache/slicetest");
const stateFile = path.join(cache, "session.json");
// Inside the project, where `slicetest` looks for scenarios. Ignored by git.
const out = path.join(root, "test/fixtures/record/recorded/session.scenario.yaml");
await rm(path.dirname(out), { recursive: true, force: true });

const session = async (...args) => {
  try {
    return (await exec(process.execPath, [cli, "session", ...args, "--config", config], { cwd: root, timeout: 180_000 })).stdout;
  } catch (e) {
    throw new Error(`session ${args.join(" ")} exited with ${e.code}:\n${e.stdout}\n${e.stderr}`);
  }
};
const check = (cond, what, output = "") => {
  if (!cond) throw new Error(`session: ${what}\n--- output ---\n${output}`);
};
const schema = JSON.parse(await readFile(path.join(root, "schema/session-output.schema.json"), "utf8"));
const ajv = new Ajv2020({ strict: false, allErrors: true }).addSchema(schema);
/** `--format json` as tools read it: versioned, and in the shape the published schema gives the command. */
const shaped = (command, text) => {
  const value = JSON.parse(text);
  const validate = ajv.getSchema(`${schema.$id}#/$defs/${command}`);
  check(value.schemaVersion === 1 && validate(value), `${command} --format json matches schema/session-output.schema.json: ${JSON.stringify(validate.errors)}`, text);
  return value;
};

let started = false;
try {
  const start = shaped("start", await session("start", "--format", "json"));
  started = true;
  const { url, token } = JSON.parse(await readFile(stateFile, "utf8"));
  check(new URL(url).hostname === "127.0.0.1", "the control endpoint binds to loopback", url);
  check(typeof token === "string" && /^[a-f0-9]{48}$/.test(token), "the state file has a 24-byte token encoded as hex");
  check(!JSON.stringify(start).includes(token), "start does not expose the token");
  check(/^http:\/\/127\.0\.0\.1:\d+$/.test(start.app), "start says where the app is", JSON.stringify(start));
  const ready = JSON.parse(await readFile(path.join(cache, "session-ready.json"), "utf8"));
  check(ready.url === url && !("token" in ready), "the readiness file does not contain the token");
  const status = shaped("status", await session("status", "--format", "json"));
  check(status.url === url && !("token" in status), "status does not expose the token");
  const again = await session("start").catch((e) => e.message);
  check(/already running/.test(again), "a second start is refused", again);

  const created = await session("request", "POST", "/polls", "--json", JSON.stringify({ title: "Dogs or cats?", a: "Dogs", b: "Cats" }));
  check(/^POST \/polls → 201 \(\d+ms\)  \{"id":2\}/.test(created), "the response comes first", created);
  check(created.includes('polls: 1 inserted\n    + {"id":2,"title":"Dogs or cats?","option_a":"Dogs","option_b":"Cats"}'), "the inserted row is shown", created);
  check(created.includes("slack: POST /hook → 200 (answered by the fallback)"), "the stub call is shown", created);

  const voted = shaped("request", await session("request", "POST", "/polls/2/votes", "--json", '{"choice":"a"}', "--format", "json"));
  check(voted.response.status === 204 && voted.changes.votes.inserted.length === 1 && voted.stubCalls.length === 0, "--format json has this request's effects only", JSON.stringify(voted, null, 2));

  const rows = await session("db", "votes");
  check(rows.trim() === '{"id":1,"poll_id":2,"choice":"a"}', "db shows the table", rows);

  const saved = await session("save", "session", "--out", out);
  check(/Wrote .*session\.scenario\.yaml: 2 request\(s\), changes in polls, votes/.test(saved), "save says what it wrote", saved);
} finally {
  if (started) {
    const stopped = await session("stop");
    if (!stopped.includes("Session stopped.")) throw new Error(`stop: ${stopped}`);
  }
}
const stateAfterStop = await access(stateFile).then(() => undefined, (error) => error.code);
check(stateAfterStop === "ENOENT", "stop removes the state file", stateAfterStop);
const status = await session("status").catch((e) => e.message);
check(/no session is running/.test(status), "status after stop says none runs", status);

const yaml = await readFile(out, "utf8");
await exec(process.execPath, [cli, "--config", config, out], { cwd: root }).catch((e) => {
  throw new Error(`replaying the saved session failed:\n${e.stdout}\n${e.stderr}\n--- scenario ---\n${yaml}`);
});
await rm(path.dirname(out), { recursive: true, force: true });
console.log("session: reported 2 requests, saved them and replayed the scenario");
