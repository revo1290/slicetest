import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "vitest";
import { App } from "../../src/environment/app.js";

const dir = mkdtempSync(path.join(os.tmpdir(), "slicetest-ready-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
writeFileSync(
  path.join(dir, "app.cjs"),
  `
const [mode, host] = process.argv.slice(2);
const server = require("node:http").createServer((_, res) => res.writeHead(mode === "503" ? 503 : 200).end());
server.listen(mode === "elsewhere" ? 0 : Number(process.env.PORT), host);
`,
);

const failure = (args: string, opts: object = {}, key?: string) =>
  App.start({ command: `node app.cjs ${args}`, ready: { path: "/" }, readyTimeout: 1500, ...opts }, dir, {}, key).then(
    async (app) => {
      await app.stop();
      throw new Error("the app became ready");
    },
    (e: Error) => e.message,
  );

test("an app that listens elsewhere is told which port it was given", async () => {
  expect(await failure("elsewhere 127.0.0.1")).toMatch(
    /^slicetest: app did not become ready within 1500ms: nothing answered GET http:\/\/127\.0\.0\.1:(\d+)\/\. It has to listen on port \1, which \{\{app\.port\}\} stands for in app\.env/,
  );
});

test("an app on the IPv6 loopback only, as listening on localhost can leave it, is named as that", async () => {
  const message = await failure("ok ::1");
  expect(message).toMatch(/: it answers on \[::1\]:(\d+) but not on 127\.0\.0\.1:\1, where slicetest calls it\. Listen on 127\.0\.0\.1 or 0\.0\.0\.0, not "localhost"/);
});

test("a ready path that keeps answering 5xx is reported with its status and key", async () => {
  expect(await failure("503 127.0.0.1", {}, "service.web")).toMatch(
    /^slicetest: service web did not become ready within 1500ms: GET http:\/\/127\.0\.0\.1:\d+\/ answered 503\. services\.web\.ready\.path has to answer below 500/,
  );
});

test("a ready log pattern that never matched is quoted", async () => {
  expect(await failure("ok 127.0.0.1", { ready: { log: "listening", flags: "i" } })).toContain(
    "did not become ready within 1500ms: no line of its output matched app.ready.log /listening/i",
  );
});
