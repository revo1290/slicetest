// `slicetest record` end to end, against dist/: record a session through the
// proxy, then replay the written scenario with `slicetest` and expect it to pass.
import { execFile, spawn } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import path from "node:path";
import { promisify } from "node:util";

const root = path.join(import.meta.dirname, "../..");
const cli = path.join(root, "dist/cli.js");
const config = path.join(root, "test/fixtures/record/slicetest.config.yaml");
// Inside the project, where `slicetest` looks for scenarios. Ignored by git.
const out = path.join(root, "test/fixtures/record/recorded/polls.scenario.yaml");
await rm(path.dirname(out), { recursive: true, force: true });

/** Runs `slicetest record`, uses the app through its proxy (a poll, a vote, a read), and stops it. */
const record = (config, out, env = {}) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [cli, "record", "--config", config, "--out", out], { cwd: root, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
  let text = "";
  const timer = setTimeout(() => {
    child.kill();
    reject(new Error(`record timed out:\n${text}`));
  }, 120_000);
  child.stderr.on("data", (d) => (text += d));
  child.stdout.on("data", async (d) => {
    text += d;
    const url = /through (http:\/\/127\.0\.0\.1:\d+)/.exec(String(d))?.[1];
    if (!url) return;
    try {
      const invalidTargetStatus = await new Promise((resolve, reject) => {
        request(url, { method: "OPTIONS", path: "*" }, (res) => {
          res.resume();
          resolve(res.statusCode);
        }).on("error", reject).end();
      });
      const json = { "content-type": "application/json" };
      const created = await (await fetch(`${url}/polls`, { method: "POST", headers: json, body: JSON.stringify({ title: "Dogs or cats?", a: "Dogs", b: "Cats" }) })).json();
      await fetch(`${url}/polls/${created.id}/votes`, { method: "POST", headers: json, body: JSON.stringify({ choice: "a" }) });
      await fetch(`${url}/polls/${created.id}?view=full`);
      await fetch(`${url}/favicon.ico`);
      child.stdin.write("\n");
      if (invalidTargetStatus !== 400) reject(new Error(`record: expected HTTP 400 for a request without an app path, got ${invalidTargetStatus}`));
    } catch (e) {
      reject(e);
    }
  });
  child.on("exit", (code) => {
    clearTimeout(timer);
    code === 0 ? resolve(text) : reject(new Error(`record exited with ${code}:\n${text}`));
  });
});
const output = await record(config, out);

const yaml = await readFile(out, "utf8");
const expect = (cond, what) => {
  if (!cond) throw new Error(`record: ${what}\n--- output ---\n${output}\n--- scenario ---\n${yaml}`);
};
expect(/Wrote .*polls\.scenario\.yaml: 3 request\(s\), 1 stub route\(s\), changes in polls, votes/.test(output), "summary line");
expect(yaml.includes("request: POST /polls\n"), "the POST is recorded");
expect(yaml.includes("?view=full"), "the read's query is recorded");
expect(yaml.includes("stub: slack\n        on: POST /hook"), "the stub's answer is recorded");
expect(yaml.includes("received: slack"), "the outbound call is asserted");
expect(/changes:\n\s+polls:\n\s+inserted: 1\n\s+votes:\n\s+inserted: 1/.test(yaml), "the database changes are counted");
expect(!yaml.includes("favicon"), "static files are left out");

// The recording replays green.
await promisify(execFile)(process.execPath, [cli, "--config", config, out], { cwd: root }).catch((e) => {
  throw new Error(`replaying the recording failed:\n${e.stdout}\n${e.stderr}\n--- scenario ---\n${yaml}`);
});
await rm(path.dirname(out), { recursive: true, force: true });
console.log("record: recorded 3 requests and replayed them");

// Behind a company proxy: the Slack stub records its upstream through it (network.proxy, network.ca).
const { startUpstreamProxy } = await import("../support/upstream-proxy.mjs");
const { Authority } = await import("../../dist/network/x509.js");
const corp = new Authority("Example Corp Root CA");
const proxy = await startUpstreamProxy({ inspect: corp, user: "jane", password: "s3cret" });
const dir = path.dirname(out);
await mkdir(dir, { recursive: true });
try {
  await writeFile(path.join(dir, "corp.pem"), corp.pem);
  const proxied = path.join(dir, "proxy.config.yaml");
  await writeFile(
    proxied,
    `app:
  command: node ../../../../examples/node-api/server.mjs
  env: { PORT: "{{app.port}}", DATABASE_URL: "{{db.url}}", SLACK_WEBHOOK_URL: "{{stub.slack}}/hook" }
  ready: { path: /health }
db:
  migrate: { sql: ../../../../examples/migrations/20260929000000_init.sql }
stubs:
  - { name: slack, upstream: https://hooks.slack.test/services, recordings: slack.recordings.yaml }
network:
  proxy: ${proxy.url.replace("//", "//jane:s3cret@")}
  ca: [corp.pem]
`,
  );
  const text = await record(proxied, path.join(dir, "proxied.scenario.yaml"), { SLICETEST_RECORD: "slack" });
  const recordings = await readFile(path.join(dir, "slack.recordings.yaml"), "utf8").catch(() => "");
  const check = (cond, what) => {
    if (!cond) throw new Error(`record behind a proxy: ${what}\n--- output ---\n${text}\n--- recordings ---\n${recordings}\n--- proxy saw ---\n${proxy.seen.join("\n")}`);
  };
  check(proxy.seen.includes("hooks.slack.test:443"), "the upstream call went through the company proxy");
  check(/path: \/hook/.test(recordings) && /via: company-proxy \(inspected\)/.test(recordings), "the proxied answer is recorded");
} finally {
  await proxy.close();
  await rm(dir, { recursive: true, force: true });
}
console.log("record: recorded a stub's upstream through a company proxy");
