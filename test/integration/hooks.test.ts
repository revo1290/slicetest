import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test } from "vitest";
import type { App } from "../../src/environment/app.js";
import { callHook, pollIdle, probeIdle } from "../../src/runner/hooks.js";

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => (s.closeAllConnections(), s.close(r)))));
});

/** A process serving `answer` for every request, and the requests it got. */
async function serve(answer: (n: number) => { status: number; body?: string; headers?: Record<string, string> }) {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const { status, body = "", headers } = answer(seen.length);
    res.writeHead(status, headers).end(body);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const proc = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, label: "app" } as App;
  return { proc, seen };
}

test("a reset hook that answers 2xx passes, with the method it was given", async () => {
  const { proc, seen } = await serve(() => ({ status: 204 }));
  await callHook(proc, { path: "/reset" }, "app.reset");
  await callHook(proc, { path: "/reset", method: "put" }, "app.reset");
  expect(seen).toEqual(["POST /reset", "PUT /reset"]);
});

test("a reset hook that answers an error, or a redirect, fails the scenario with what it said", async () => {
  const { proc } = await serve((n) => (n === 1 ? { status: 500, body: "boom" } : { status: 302, headers: { location: "http://elsewhere.invalid/" } }));
  await expect(callHook(proc, { path: "/reset" }, "app.reset")).rejects.toThrow("slicetest: app.reset: POST /reset answered 500: boom. The app's in-process state wasn't reset");
  await expect(callHook(proc, { path: "/reset" }, "app.reset")).rejects.toThrow("answered 302");
});

test("a reset hook that can't be reached says the app's state wasn't reset", async () => {
  const { proc } = await serve(() => ({ status: 200 }));
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => (s.closeAllConnections(), s.close(r)))));
  await expect(callHook(proc, { path: "/reset" }, "app.reset")).rejects.toThrow(/app\.reset: POST \/reset failed: .*The app's in-process state wasn't reset/);
});

test("a hook path that leaves the app is refused before any request is sent", async () => {
  const { proc, seen } = await serve(() => ({ status: 200 }));
  await expect(callHook(proc, { path: "//other.invalid/x" }, "app.reset")).rejects.toThrow('hook path "//other.invalid/x" leaves the app (http://other.invalid)');
  expect(await probeIdle(proc, { path: "//other.invalid/x" })).toBe(false);
  expect(seen).toEqual([]);
});

test("probeIdle is one look: true for 2xx, false for anything else", async () => {
  const { proc } = await serve((n) => ({ status: n === 1 ? 200 : 503 }));
  expect(await probeIdle(proc, { path: "/idle" })).toBe(true);
  expect(await probeIdle(proc, { path: "/idle" })).toBe(false);
});

test("pollIdle waits until the process answers 2xx", async () => {
  const { proc, seen } = await serve((n) => ({ status: n < 3 ? 503 : 200 }));
  await pollIdle(proc, { path: "/idle", timeout: 2000 }, "app.idle");
  expect(seen).toEqual(["GET /idle", "GET /idle", "GET /idle"]);
});

test("pollIdle gives up after the timeout, saying what the process last answered", async () => {
  const { proc } = await serve(() => ({ status: 503, body: "busy" }));
  await expect(pollIdle(proc, { path: "/idle", timeout: 150 }, "app.idle")).rejects.toThrow(/app\.idle: the app still had background work after \d+ms \(GET \/idle last answered: 503 busy\)\. Left running/);
});

test("pollIdle stops at the test's own deadline when that comes first, and says so", async () => {
  const { proc } = await serve(() => ({ status: 503 }));
  await expect(pollIdle(proc, { path: "/idle", timeout: 5000 }, "app.idle", Date.now() + 150)).rejects.toThrow("the test's own timeout left no more (raise it, or lower app.idle.timeout)");
});
