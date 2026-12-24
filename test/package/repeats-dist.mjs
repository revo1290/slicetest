// `slicetest --repeats <n>` against dist/, with whichever Vitest is installed: the runs are counted in the app,
// as a Vitest that ignores the option reports the same green run.
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const cli = path.join(import.meta.dirname, "../..", "dist/cli.js");
const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-repeats-"));
const log = path.join(dir, "requests.log");

async function slicetest(...args) {
  await writeFile(log, "");
  const run = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8", timeout: 60_000 });
  const requests = (await readFile(log, "utf8")).split("\n").filter(Boolean);
  return { status: run.status, requests, output: `${run.stdout}\n${run.stderr}` };
}
function check(what, run, status, requests) {
  if (run.status !== status || run.requests.length !== requests) {
    throw new Error(`${what}: expected exit ${status} after ${requests} request(s), got exit ${run.status} after ${run.requests.length}\n${run.output.slice(-2500)}`);
  }
}

try {
  await writeFile(path.join(dir, "app.mjs"), `import { appendFileSync } from "node:fs";
import http from "node:http";
let flaky = 0;
http.createServer((req, res) => {
  appendFileSync("requests.log", req.url + "\\n");
  res.writeHead(req.url === "/flaky" && ++flaky === 2 ? 500 : 200).end("ok");
}).listen(Number(process.env.PORT), "127.0.0.1", () => console.log("ready"));
`);
  await writeFile(path.join(dir, "slicetest.config.yaml"), `app: { command: node app.mjs, env: { PORT: "{{app.port}}" }, ready: { log: ready } }\ndb: false\n`);
  for (const name of ["steady", "flaky"]) {
    await writeFile(path.join(dir, `${name}.scenario.yaml`), `scenarios:\n  - name: ${name}\n    steps:\n      - request: GET /${name}\n        expect: { status: 200 }\n`);
  }

  check("a run without --repeats", await slicetest("steady"), 0, 1);
  check("--repeats 3", await slicetest("steady", "--repeats", "3"), 0, 4);
  check("a scenario that fails its second time, run once", await slicetest("flaky"), 0, 1);
  check("the same with --repeats 3", await slicetest("flaky", "--repeats", "3"), 1, 4);
  console.log("--repeats: every scenario runs that many more times, and one failed run fails it");
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
