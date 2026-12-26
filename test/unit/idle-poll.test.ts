import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test } from "vitest";
import type { App } from "../../src/environment/app.js";
import { pollIdle } from "../../src/runner/hooks.js";

let server: http.Server;
afterEach(() => {
  server.closeAllConnections();
  server.close();
});

/** An app whose `idle` path is answered by `handler`, which gets the number of the request. */
async function app(handler: (n: number, res: http.ServerResponse) => void) {
  let n = 0;
  server = http.createServer((_, res) => handler(++n, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, label: "app" } as App;
}

const busy = (res: http.ServerResponse) => res.writeHead(503).end('{"pending":1}');

test("a last look that the timeout cut short doesn't hide what the app answered before", async () => {
  const proc = await app((n, res) => { if (n === 1) busy(res); });
  await expect(pollIdle(proc, { path: "/idle", timeout: 400 }, "app.idle")).rejects.toThrow('(GET /idle last answered: 503 {"pending":1}; the latest request got no answer: ');
});

test("an app that never answered isn't said to have answered", async () => {
  const proc = await app(() => {});
  await expect(pollIdle(proc, { path: "/idle", timeout: 200 }, "app.idle")).rejects.toThrow("(GET /idle got no answer: ");
});

test("a busy app that answers every time is reported by its answer alone", async () => {
  const proc = await app((_, res) => busy(res));
  await expect(pollIdle(proc, { path: "/idle", timeout: 200 }, "app.idle")).rejects.toThrow('(GET /idle last answered: 503 {"pending":1})');
});
