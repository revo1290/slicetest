import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { resolveOptions } from "../../src/config/config.js";
import { Runtime } from "../../src/runner/runtime.js";
import { App } from "../../src/environment/app.js";

// Stands in for an app whose port was taken between slicetest picking it and the app binding it.
const SCRIPT = `
const fs = require("node:fs");
const marker = process.argv[2];
if (!fs.existsSync(marker)) {
  fs.writeFileSync(marker, process.env.PORT);
  console.error("Error: listen EADDRINUSE: address already in use 127.0.0.1:" + process.env.PORT);
  process.exit(1);
}
require("node:http").createServer((_, res) => res.end("ok")).listen(Number(process.env.PORT), "127.0.0.1");
`;

// Binds for real; every start is recorded in ports.txt, a refused one also in refused.txt.
const BINDS = `
const fs = require("node:fs");
fs.appendFileSync("ports.txt", process.env.PORT + "\\n");
const server = require("node:http").createServer((_, res) => res.end("ok"));
server.on("error", (error) => {
  fs.writeFileSync("refused.txt", error.code);
  console.error(error.message);
  process.exit(1);
});
server.listen(Number(process.env.PORT), "127.0.0.1");
`;

function setup(script = SCRIPT) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "slicetest-port-"));
  writeFileSync(path.join(dir, "app.cjs"), script);
  return dir;
}

test("starts again on another port when the app finds its port taken", async () => {
  const dir = setup();
  const app = await App.start({ command: "node app.cjs first.txt", ready: { path: "/" } }, dir, {});
  try {
    expect(await (await fetch(`http://127.0.0.1:${app.port}/`)).text()).toBe("ok");
  } finally {
    await app.stop();
  }
});

/** Something else on the port: it hangs up on whoever connects, so a readiness check isn't answered by it. */
async function holdPort() {
  const holder = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
  const { port } = holder.address() as { port: number };
  return { port, release: () => new Promise((resolve) => holder.close(resolve)) };
}

// The port of a restarted app whose {{app.url}} a service holds, taken while the database was reset.
test("waits for a fixed port that something else holds for a moment, and starts on it", async () => {
  const dir = setup(BINDS);
  const holder = await holdPort();
  const starting = App.start({ command: "node app.cjs", ready: { path: "/" } }, dir, {}, "app", holder.port);
  starting.catch(() => {});
  await expect.poll(() => existsSync(path.join(dir, "refused.txt")), { timeout: 10_000, interval: 10 }).toBe(true);
  await holder.release();
  const app = await starting;
  try {
    expect(app.port).toBe(holder.port);
    expect(await (await fetch(app.url)).text()).toBe("ok");
  } finally {
    await app.stop();
  }
});

test("gives up on a fixed port that stays taken, without moving the process", async () => {
  const dir = setup(BINDS);
  const holder = await holdPort();
  try {
    await expect(App.start({ command: "node app.cjs", ready: { path: "/" } }, dir, {}, "service.worker", holder.port)).rejects.toThrow(
      "EADDRINUSE",
    );
    const ports = readFileSync(path.join(dir, "ports.txt"), "utf8").trim().split("\n");
    expect(ports.length).toBeGreaterThan(1);
    expect(new Set(ports)).toEqual(new Set([String(holder.port)]));
  } finally {
    await holder.release();
  }
});

test("a frontend that fails to start releases the already listening app", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "slicetest-frontend-"));
  try {
    writeFileSync(path.join(dir, "app.cjs"), `
      require("node:fs").writeFileSync("port.txt", process.env.PORT);
      require("node:http").createServer((_, res) => res.end("ok")).listen(Number(process.env.PORT), "127.0.0.1");
    `);
    const opts = resolveOptions({
      db: false,
      app: { command: "node app.cjs" },
      services: { web: { command: "node web.cjs", env: { API: "{{app.url}}", BAD: "{{missing}}" } } },
    }, dir);
    await expect(Runtime.start(opts, { adminUrl: "", template: "", prefix: "" })).rejects.toThrow("unknown placeholder {{missing}} in service.web.env");
    const port = readFileSync(path.join(dir, "port.txt"), "utf8");
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
