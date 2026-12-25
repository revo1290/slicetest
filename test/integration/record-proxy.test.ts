import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { runSession } from "../../src/record/record.js";
import type { ScenarioContext } from "../../src/runner/runtime.js";
import { sleep } from "../../src/util/sleep.js";

test("a client that gives up halfway through a request leaves the recording running", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-record-proxy-"));
  const app = http.createServer((_req, res) => void res.writeHead(200, { "content-type": "text/plain" }).end("ok"));
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  const ctx = { app: { url: `http://127.0.0.1:${(app.address() as AddressInfo).port}` }, db: { changes: async () => ({}) } } as unknown as ScenarioContext;
  const session = { stateFile: path.join(dir, "state.json"), stopFile: path.join(dir, "stop"), out: path.join(dir, "r.scenario.yaml"), port: 0, stubs: [] };
  try {
    const running = runSession(ctx, session);
    while (!existsSync(session.stateFile)) await sleep(20);
    const { url } = JSON.parse(await readFile(session.stateFile, "utf8")) as { url: string };
    // A browser that reloads during an upload: half a body, then the connection closes.
    const socket = net.connect(Number(new URL(url).port), "127.0.0.1");
    socket.write("POST /upload HTTP/1.1\r\nhost: x\r\ncontent-length: 100\r\n\r\nhalf");
    await sleep(100);
    socket.destroy();
    await sleep(100);
    expect(await (await fetch(`${url}/next`)).text()).toBe("ok");
    await writeFile(session.stopFile, "");
    await running;
    const yaml = await readFile(session.out, "utf8");
    expect(yaml).toContain("request: GET /next");
    expect(yaml).not.toContain("/upload");
  } finally {
    app.closeAllConnections();
    app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
