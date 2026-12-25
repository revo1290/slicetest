import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync, zstdCompressSync } from "node:zlib";
import { afterAll, beforeAll, expect, test } from "vitest";
import { Redactor } from "../../src/reporting/redact.js";
import { mergeRecordings, readRecordings, Recorder } from "../../src/stubs/recording.js";
import { Stub } from "../../src/stubs/stub.js";
import { fixtures, repoRoot } from "../support/paths.js";

const exec = promisify(execFile);
let upstream: http.Server;
let upstreamUrl = "";
const seen: { url: string; auth?: string; host?: string; body: string }[] = [];
let dir = "";

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-rec-test-"));
  upstream = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    seen.push({ url: req.url!, auth: req.headers.authorization, host: req.headers.host, body });
    const url = new URL(req.url!, "http://x");
    if (url.searchParams.get("city") === "atlantis") return res.writeHead(404, { "content-type": "text/plain", "set-cookie": "s=1" }).end("unknown city");
    res.writeHead(200, { "content-type": "application/json", date: "Tue, 29 Sep 2026 00:00:00 GMT", "x-request-id": "abc" });
    res.end(JSON.stringify(url.pathname.endsWith("/counter") ? { n: seen.length } : { city: url.searchParams.get("city"), temp: 21 }));
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
});

afterAll(async () => {
  upstream.closeAllConnections();
  await new Promise((r) => upstream.close(r));
  await rm(dir, { recursive: true, force: true });
});

async function stubWith(recorder: Recorder) {
  const stub = await Stub.start("svc");
  stub.fallback((call) => recorder.answer(call), recorder.hint());
  return stub;
}

test("in record mode, unrouted calls go to the upstream (under its path prefix) and are recorded without noisy headers", async () => {
  const recorder = await Recorder.load("svc", path.join(dir, "a.yaml"), `${upstreamUrl}/v2`, true);
  const stub = await stubWith(recorder);
  try {
    const res = await fetch(`${stub.url}/forecast?city=osaka&b=2`, { headers: { authorization: "Bearer t" } });
    expect(await res.json()).toEqual({ city: "osaka", temp: 21 });
    expect(seen.at(-1)).toMatchObject({ url: "/v2/forecast?city=osaka&b=2", auth: "Bearer t", host: new URL(upstreamUrl).host });
    expect(recorder.added()).toEqual([
      {
        request: { method: "GET", path: "/forecast", query: { b: "2", city: "osaka" } },
        response: { status: 200, headers: { "content-type": "application/json" }, json: { city: "osaka", temp: 21 } },
      },
    ]);
  } finally {
    await stub.close();
  }
});

test("replay answers from the recordings, in order for identical requests, and explains a miss", async () => {
  const file = path.join(dir, "b.yaml");
  await mergeRecordings(file, upstreamUrl, [
    { request: { method: "POST", path: "/counter", json: { a: 1, b: 2 } }, response: { status: 200, json: { n: 1 } } },
    { request: { method: "POST", path: "/counter", json: { a: 1, b: 2 } }, response: { status: 200, json: { n: 2 } } },
  ]);
  const recorder = await Recorder.load("svc", file, upstreamUrl, false);
  const stub = await stubWith(recorder);
  const post = (json: unknown) => fetch(`${stub.url}/counter`, { method: "POST", body: JSON.stringify(json) }).then((r) => r.json());
  try {
    const before = seen.length;
    // Key order in the JSON body doesn't matter.
    expect(await post({ b: 2, a: 1 })).toEqual({ n: 1 });
    expect(await post({ a: 1, b: 2 })).toEqual({ n: 2 });
    expect(await post({ a: 1, b: 2 })).toEqual({ n: 2 });
    recorder.reset();
    expect(await post({ a: 1, b: 2 })).toEqual({ n: 1 });
    expect(seen.length).toBe(before);

    const miss = await fetch(`${stub.url}/counter`, { method: "POST", body: "{}" });
    expect(miss.status).toBe(501);
    expect(await miss.text()).toBe(`slicetest: no stub for POST /counter (no recording in ${file} either; run with SLICETEST_RECORD=svc to record it from ${upstreamUrl})`);
  } finally {
    await stub.close();
  }
});

test("credentials in the query and body are recorded redacted, and replay for any key", async () => {
  const recorder = await Recorder.load("svc", path.join(dir, "secrets.yaml"), upstreamUrl, true);
  const stub = await stubWith(recorder);
  try {
    await fetch(`${stub.url}/forecast?city=kyoto&appid=real-key-123`);
    await fetch(`${stub.url}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials&client_secret=s3cr3t" });
    await fetch(`${stub.url}/login`, { method: "POST", body: JSON.stringify({ user: { name: "a", password: "hunter2" }, key: "user:1" }) });
    expect(seen.at(-3)!.url).toBe("/forecast?city=kyoto&appid=real-key-123");
    expect(seen.at(-2)!.body).toBe("grant_type=client_credentials&client_secret=s3cr3t");
    expect(recorder.added().map((r) => r.request)).toEqual([
      { method: "GET", path: "/forecast", query: { appid: "[redacted]", city: "kyoto" } },
      { method: "POST", path: "/token", body: "grant_type=client_credentials&client_secret=[redacted]" },
      { method: "POST", path: "/login", json: { user: { name: "a", password: "[redacted]" }, key: "user:1" } },
    ]);
  } finally {
    await stub.close();
  }

  const file = path.join(dir, "secrets-replay.yaml");
  await mergeRecordings(file, upstreamUrl, recorder.added());
  expect(await readFile(file, "utf8")).not.toMatch(/real-key-123|s3cr3t|hunter2/);
  const replay = await stubWith(await Recorder.load("svc", file, upstreamUrl, false));
  try {
    const before = seen.length;
    expect((await fetch(`${replay.url}/forecast?city=kyoto&appid=test-key`)).status).toBe(200);
    expect((await fetch(`${replay.url}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials&client_secret=dummy" })).status).toBe(200);
    expect((await fetch(`${replay.url}/forecast?city=nara&appid=test-key`)).status).toBe(501);
    expect(seen.length).toBe(before);
  } finally {
    await replay.close();
  }
});

test("merging skips exact duplicates and writes a commented YAML list", async () => {
  const file = path.join(dir, "c.yaml");
  const e = { request: { method: "GET", path: "/x" }, response: { status: 204 } };
  await mergeRecordings(file, upstreamUrl, [e]);
  await mergeRecordings(file, upstreamUrl, [e, { ...e, response: { status: 200, body: "hi" } }]);
  expect(await readRecordings(file)).toEqual([e, { ...e, response: { status: 200, body: "hi" } }]);
  expect(await readFile(file, "utf8")).toMatch(/^# Recorded by slicetest from http/);

  await writeFile(file, "just: a map\n");
  await expect(readRecordings(file)).rejects.toThrow(`${file} is not a recordings file`);
});

test("a fixture records against the real service once, then replays with the service gone", async () => {
  const root = repoRoot;
  const vitest = path.join(root, "node_modules/vitest/vitest.mjs");
  const config = path.join(fixtures, "recording/vitest.config.ts");
  const file = path.join(dir, "weather.yaml");
  const run = (env: Record<string, string>) =>
    exec(process.execPath, [vitest, "run", "--config", config], { cwd: root, env: { ...process.env, RECORDINGS_FILE: file, ...env } });

  const recorded = await run({ SLICETEST_RECORD: "weather", UPSTREAM_URL: upstreamUrl });
  expect(recorded.stdout).toContain(`slicetest: recorded 2 call(s) to ${upstreamUrl}`);
  const saved = await readFile(file, "utf8");
  expect(saved).not.toMatch(/real-token|set-cookie|x-request-id|date:/i);
  const entries = await readRecordings(file);
  expect(entries).toHaveLength(2);
  expect(entries).toEqual(
    expect.arrayContaining([
      { request: { method: "GET", path: "/forecast", query: { city: "atlantis" } }, response: { status: 404, headers: { "content-type": "text/plain" }, body: "unknown city" } },
      { request: { method: "GET", path: "/forecast", query: { city: "tokyo" } }, response: { status: 200, headers: { "content-type": "application/json" }, json: { city: "tokyo", temp: 21 } } },
    ]),
  );

  const before = seen.length;
  // No upstream now (the default points at a closed port): everything comes from the file.
  const replayed = await run({ UPSTREAM_URL: "" });
  expect(replayed.stdout).not.toContain("recorded");
  expect(seen.length).toBe(before);
  expect(await readFile(file, "utf8")).toBe(saved);
}, 120_000);

test("a repeated query parameter is recorded with every value and tells requests apart; a JSON string reply stays JSON", async () => {
  const file = path.join(dir, "repeat.yaml");
  await mergeRecordings(file, upstreamUrl, [
    { request: { method: "GET", path: "/items", query: { ids: ["1", "2"] } }, response: { status: 200, json: [1, 2] } },
    { request: { method: "GET", path: "/items", query: { ids: "2" } }, response: { status: 200, json: [2] } },
    { request: { method: "GET", path: "/status" }, response: { status: 200, headers: { "content-type": "application/json" }, json: "ok" } },
  ]);
  const recorder = await Recorder.load("svc", file, upstreamUrl, false);
  const stub = await stubWith(recorder);
  try {
    expect(await (await fetch(`${stub.url}/items?ids=1&ids=2`)).json()).toEqual([1, 2]);
    expect(await (await fetch(`${stub.url}/items?ids=2`)).json()).toEqual([2]);
    expect((await fetch(`${stub.url}/items?ids=2&ids=1`)).status).toBe(501);
    expect(await (await fetch(`${stub.url}/status`)).text()).toBe('"ok"');
  } finally {
    await stub.close();
  }

  const recording = await Recorder.load("svc", path.join(dir, "repeat-rec.yaml"), upstreamUrl, true);
  const live = await stubWith(recording);
  try {
    await fetch(`${live.url}/forecast?city=a&city=b`);
    expect(recording.added()[0]!.request.query).toEqual({ city: ["a", "b"] });
  } finally {
    await live.close();
  }
});

test("in record mode, calls to the upstream go through the company proxy and trust its CA", async () => {
  const { Upstream } = await import("../../src/network/network.js");
  const { Authority } = await import("../../src/network/x509.js");
  const { startUpstreamProxy } = await import("../support/upstream-proxy.mjs");
  const tls = await import("node:tls");
  const corp = new Authority("Example Corp Root CA");
  const proxy = await startUpstreamProxy({ inspect: corp, user: "jane", password: "pw" });
  const network = { upstream: Upstream.from({ HTTPS_PROXY: proxy.url.replace("//", "//jane:pw@") }), roots: [...tls.rootCertificates, corp.pem] };
  const recorder = await Recorder.load("svc", path.join(dir, "proxied.yaml"), "https://api.recorded.test/v1", true, network);
  const stub = await stubWith(recorder);
  try {
    const res = await fetch(`${stub.url}/items?page=2`);
    expect(await res.json()).toEqual({ via: "company-proxy (inspected)", host: "api.recorded.test", path: "/v1/items?page=2" });
    expect(proxy.seen).toEqual(["api.recorded.test:443"]);
    expect(recorder.added()).toEqual([
      {
        request: { method: "GET", path: "/items", query: { page: "2" } },
        response: { status: 200, headers: { "content-type": "application/json" }, json: { via: "company-proxy (inspected)", host: "api.recorded.test", path: "/v1/items?page=2" } },
      },
    ]);
  } finally {
    await stub.close();
    await proxy.close();
  }
});

/** An upstream that keeps the bytes it was sent and answers with `reply`. */
async function byteUpstream(type: string, reply: Buffer) {
  const sent: { headers: http.IncomingHttpHeaders; body: Buffer }[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    sent.push({ headers: req.headers, body: Buffer.concat(chunks) });
    res.writeHead(200, { "content-type": type }).end(reply);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { sent, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => (server.closeAllConnections(), server.close()) };
}

// PNG's signature, then bytes that are no UTF-8.
const BINARY = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xfe]);

test("recording passes bytes through as they are, both ways, and replays a binary reply byte for byte", async () => {
  const up = await byteUpstream("image/png", BINARY);
  const file = path.join(dir, "binary.yaml");
  const recorder = await Recorder.load("svc", file, up.url, true);
  const stub = await stubWith(recorder);
  try {
    const upload = () => fetch(`${stub.url}/thumbnail`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: BINARY });
    expect(Buffer.from(await (await upload()).arrayBuffer())).toEqual(BINARY);
    expect(up.sent[0]!.body).toEqual(BINARY);
    await mergeRecordings(file, up.url, recorder.added());
    const replay = await stubWith(await Recorder.load("svc", file, up.url, false));
    try {
      const res = await fetch(`${replay.url}/thumbnail`, { method: "POST", body: BINARY });
      expect([res.status, res.headers.get("content-type")]).toEqual([200, "image/png"]);
      expect(Buffer.from(await res.arrayBuffer())).toEqual(BINARY);
    } finally {
      await replay.close();
    }
  } finally {
    await stub.close();
    up.close();
  }
});

test("a text reply that isn't UTF-8 keeps its bytes, and the credentials in it are still hidden", async () => {
  // Latin-1: "café" with é as the single byte 0xE9.
  const up = await byteUpstream("text/plain; charset=iso-8859-1", Buffer.from("caf\u00e9 access_token=abc123secret", "latin1"));
  const recorder = await Recorder.load("svc", path.join(dir, "latin1.yaml"), up.url, true);
  const stub = await stubWith(recorder);
  try {
    expect(Buffer.from(await (await fetch(`${stub.url}/menu`)).arrayBuffer()).toString("latin1")).toBe("caf\u00e9 access_token=abc123secret");
    const stored = Buffer.from(recorder.added()[0]!.response.base64!, "base64").toString("latin1");
    expect(stored).toBe("caf\u00e9 access_token=[redacted]");
  } finally {
    await stub.close();
    up.close();
  }
});

test.each([
  ["gzip", gzipSync],
  ["br", brotliCompressSync],
  ["deflate", deflateSync],
  // Some clients send deflate without the zlib header.
  ["deflate", deflateRawSync],
  ["zstd", zstdCompressSync],
])("a %s request body is matched as what it holds, and recorded that way while the upstream gets the bytes sent", async (encoding, compress) => {
  const up = await byteUpstream("application/json", Buffer.from('{"ok":true}'));
  const recorder = await Recorder.load("svc", path.join(dir, "compressed.yaml"), up.url, true);
  const stub = await stubWith(recorder);
  try {
    const body = compress(Buffer.from('{"n":1}'));
    const headers = { "content-type": "application/json", "content-encoding": encoding };
    stub.on("POST", "/events", { json: { n: 1 } }).reply(202);
    expect((await fetch(`${stub.url}/events`, { method: "POST", headers, body })).status).toBe(202);
    expect((await fetch(`${stub.url}/other`, { method: "POST", headers, body })).status).toBe(200);
    expect(up.sent[0]!.body).toEqual(body);
    expect(up.sent[0]!.headers["content-encoding"]).toBe(encoding);
    expect(recorder.added()[0]!.request).toEqual({ method: "POST", path: "/other", json: { n: 1 } });
  } finally {
    await stub.close();
    up.close();
  }
});

test("a multipart form replays although each request draws a new boundary, and its secret fields aren't stored", async () => {
  const up = await byteUpstream("application/json", Buffer.from('{"id":"file_1"}'));
  const file = path.join(dir, "multipart.yaml");
  const recorder = await Recorder.load("svc", file, up.url, true);
  const stub = await stubWith(recorder);
  const form = (purpose: string) => {
    const f = new FormData();
    f.set("purpose", purpose);
    f.set("client_secret", "very-secret-value");
    f.set("password", "hunter2\r\nwith a second line");
    f.set("file", new Blob(["hello"], { type: "text/plain" }), "a.txt");
    return f;
  };
  try {
    await fetch(`${stub.url}/files`, { method: "POST", body: form("avatar") });
    await mergeRecordings(file, up.url, recorder.added());
    const text = await readFile(file, "utf8");
    expect(text).not.toContain("very-secret-value");
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("second line");
    expect(text).toContain("avatar");
    const replay = await stubWith(await Recorder.load("svc", file, up.url, false));
    try {
      expect(await (await fetch(`${replay.url}/files`, { method: "POST", body: form("avatar") })).json()).toEqual({ id: "file_1" });
      // The fields that aren't secrets still tell requests apart.
      expect((await fetch(`${replay.url}/files`, { method: "POST", body: form("invoice") })).status).toBe(501);
    } finally {
      await replay.close();
    }
  } finally {
    await stub.close();
    up.close();
  }
});

test.each(["application/octet-stream", "application/yaml", ""])("credentials in a reply that isn't UTF-8 are hidden whatever it is labelled (%j)", async (type) => {
  const up = await byteUpstream(type, Buffer.from('{"name":"caf\u00e9","access_token":"tok_live_secret"}', "latin1"));
  const recorder = await Recorder.load("svc", path.join(dir, "unlabelled.yaml"), up.url, true);
  const stub = await stubWith(recorder);
  try {
    await (await fetch(`${stub.url}/token`)).arrayBuffer();
    expect(Buffer.from(recorder.added()[0]!.response.base64!, "base64").toString("latin1")).toBe('{"name":"caf\u00e9","access_token":"[redacted]"}');
  } finally {
    await stub.close();
    up.close();
  }
});

test("a zip-based reply is stored byte for byte, although its type says xml", async () => {
  // A zip starts with PK and has NUL bytes; the text in it happens to match a redact pattern.
  const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff]), Buffer.from("secret-123")]);
  const up = await byteUpstream("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", zip);
  const recorder = await Recorder.load("svc", path.join(dir, "zip.yaml"), up.url, true, undefined, Redactor.from({ patterns: ["secret-\\d+"] }));
  const stub = await stubWith(recorder);
  try {
    await (await fetch(`${stub.url}/sheet`)).arrayBuffer();
    expect(Buffer.from(recorder.added()[0]!.response.base64!, "base64")).toEqual(zip);
  } finally {
    await stub.close();
    up.close();
  }
});
