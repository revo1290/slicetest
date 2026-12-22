import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { Interceptor } from "../../src/network/intercept.js";
import { send, trustedCertificates, Upstream } from "../../src/network/network.js";
import { Authority } from "../../src/network/x509.js";
import { startUpstreamProxy, type TestProxy } from "../support/upstream-proxy.mjs";

const exec = promisify(execFile);
// The company's root CA: its TLS-inspecting proxy signs a certificate for every host with it.
const corp = new Authority("Example Corp Root CA");
const stub = http.createServer((req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ via: "stub", host: req.headers.host, path: req.url })));
let dir: string;
let proxy: TestProxy;
let interceptor: Interceptor;

const available = async (cmd: string, args: string[]) => exec(cmd, args).then(() => true, () => false);
// On Windows, Python is often `python` with no `python3`.
const python = (await available("python3", ["--version"])) ? "python3" : (await available("python", ["--version"])) ? "python" : undefined;
const java = await available("java", ["-version"]);

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-corp-"));
  await writeFile(path.join(dir, "corp.pem"), corp.pem);
  if (java) await exec("keytool", ["-importcert", "-noprompt", "-alias", "corp", "-file", path.join(dir, "corp.pem"), "-keystore", path.join(dir, "corp.jks"), "-storetype", "JKS", "-storepass", "changeit"]);
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  proxy = await startUpstreamProxy({ inspect: corp, user: "jane", password: "s3cret" });
  const { port } = new URL(proxy.url);
  const proxyUrl = `http://jane:s3cret@127.0.0.1:${port}`;
  // What a developer's machine at the company has: the proxy in the environment, the
  // company CA for Node in NODE_EXTRA_CA_CERTS and for the JVM in its own trust store.
  const env = {
    HTTPS_PROXY: proxyUrl,
    HTTP_PROXY: proxyUrl,
    NO_PROXY: "internal.corp.test",
    NODE_EXTRA_CA_CERTS: path.join(dir, "corp.pem"),
    ...(java ? { JAVA_TOOL_OPTIONS: `-Djavax.net.ssl.trustStore=${path.join(dir, "corp.jks")} -Djavax.net.ssl.trustStoreType=JKS` } : {}),
  };
  interceptor = await Interceptor.start(new Map([["api.weather.test", { attach: (s: net.Socket) => stub.emit("connection", s), port: (stub.address() as AddressInfo).port }]]), {
    upstream: Upstream.from(env),
    trust: await trustedCertificates({ env, system: () => [] }),
  });
  // On Windows CI this hook hit Vitest's 10 s default while keytool (a JVM start) still held corp.jks.
}, 120_000);
afterAll(async () => {
  await interceptor?.close();
  await proxy?.close();
  stub.close();
  // Windows keeps a file locked for a moment after the process that wrote it ends.
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
});

/** A client started as slicetest starts the app: the machine's environment, then slicetest's. */
async function client(cmd: string, args: string[]) {
  // The app's own environment no longer has the company proxy or CA: only slicetest's files bring the CA.
  const { HTTPS_PROXY, HTTP_PROXY, https_proxy, http_proxy, NO_PROXY, no_proxy, NODE_EXTRA_CA_CERTS, SSL_CERT_FILE, REQUESTS_CA_BUNDLE, CURL_CA_BUNDLE, JAVA_TOOL_OPTIONS, ...rest } = process.env;
  const { stdout } = await exec(cmd, args, { env: { ...rest, ...interceptor.env(rest) }, timeout: 60_000 });
  return JSON.parse(stdout.trim().split("\n").at(-1)!);
}

test("Node: calls to hosts no stub answers go through the company proxy, and its certificates verify", async () => {
  const fetchIt = (url: string) => client(process.execPath, ["-e", `fetch(${JSON.stringify(url)}).then(r => r.text()).then(console.log)`]);
  // The proxy is shared with the other tests, one of which is refused on purpose: count from here.
  const before = { seen: proxy.seen.length, refused: proxy.refused };
  expect(await fetchIt("https://api.real.test/v1/items")).toEqual({ via: "company-proxy (inspected)", host: "api.real.test", path: "/v1/items" });
  // Node's fetch tunnels plain HTTP (CONNECT plain.real.test:80) before 26.14 and sends an absolute URL after it.
  const plain = await fetchIt("http://plain.real.test/ping");
  expect(plain).toMatchObject({ via: "company-proxy", host: "plain.real.test" });
  expect(["/ping", "http://plain.real.test/ping"]).toContain(plain.path);
  // A stubbed host never reaches the proxy.
  expect(await fetchIt("https://api.weather.test/now")).toEqual({ via: "stub", host: "api.weather.test", path: "/now" });
  const seen = proxy.seen.slice(before.seen);
  expect(seen).toEqual(expect.arrayContaining(["api.real.test:443", expect.stringMatching(/^(plain\.real\.test:80|http:\/\/plain\.real\.test\/ping)$/)]));
  expect(seen.some((s) => s.includes("weather"))).toBe(false);
  expect(proxy.refused).toBe(before.refused);
  expect([...interceptor.passedThrough]).toEqual(expect.arrayContaining(["api.real.test", "plain.real.test"]));
});

test.runIf(!!python)("Python: urllib verifies the company proxy's certificate through SSL_CERT_FILE", async () => {
  const py = "import urllib.request; print(urllib.request.urlopen('https://py.real.test/v1').read().decode())";
  expect(await client(python!, ["-c", py])).toEqual({ via: "company-proxy (inspected)", host: "py.real.test", path: "/v1" });
  // Plain HTTP is sent to the proxy as an absolute URL, with slicetest's credentials.
  const plain = "import urllib.request; print(urllib.request.urlopen('http://py.real.test/plain').read().decode())";
  expect(await client(python!, ["-c", plain])).toMatchObject({ via: "company-proxy", path: "http://py.real.test/plain" });
}, 30_000);

test.runIf(java)("JVM: HttpClient and HttpURLConnection trust the company CA that was in the JVM's own trust store", async () => {
  const source = path.join(dir, "Probe.java");
  await writeFile(
    source,
    `import java.net.*; import java.net.http.*;
public class Probe { public static void main(String[] a) throws Exception {
  var u = URI.create("https://jvm.real.test/v1");
  String one = new String(((HttpURLConnection) u.toURL().openConnection()).getInputStream().readAllBytes());
  String two = HttpClient.newHttpClient().send(HttpRequest.newBuilder(u).build(), HttpResponse.BodyHandlers.ofString()).body();
  System.out.println(one.equals(two) ? two : "different: " + one + " / " + two);
} }`,
  );
  // The JVM reads its trust store from JAVA_TOOL_OPTIONS: slicetest's, which now holds the company CA too.
  expect(await client("java", [source])).toEqual({ via: "company-proxy (inspected)", host: "jvm.real.test", path: "/v1" });
}, 120_000);

test("hosts in NO_PROXY are reached directly, not through the proxy", async () => {
  const port = Number(new URL(interceptor.url).port);
  const socket = net.connect(port, "127.0.0.1");
  socket.write("CONNECT wiki.internal.corp.test:443 HTTP/1.1\r\nHost: wiki.internal.corp.test:443\r\n\r\n");
  const reply = String(await new Promise((r) => socket.once("data", r)));
  socket.destroy();
  // The name doesn't resolve, so the direct connection fails; what matters is the proxy never saw it.
  expect(reply).toMatch(/^HTTP\/1\.1 502/);
  expect(proxy.seen.some((s) => s.includes("internal"))).toBe(false);
});

test("the bundle, NODE_EXTRA_CA_CERTS and the JVM trust store hold the CAs found on the machine", async () => {
  const env = interceptor.env({});
  for (const file of [env.SSL_CERT_FILE!, env.NODE_EXTRA_CA_CERTS!]) expect(await readFile(file, "utf8")).toContain(corp.pem.trim());
  const { readTrustStore } = await import("../../src/network/keystore.js");
  const stored = readTrustStore(await readFile(interceptor.files.trustStore)).map((d) => d.toString("hex"));
  expect(stored).toContain(corp.der.toString("hex"));
});

test("a proxy that refuses slicetest's credentials gives the app a 502, and the failure is kept with its reason", async () => {
  const wrong = await Interceptor.start(new Map(), { upstream: Upstream.from({ HTTPS_PROXY: `http://jane:wrong@127.0.0.1:${new URL(proxy.url).port}` }) });
  try {
    const socket = net.connect(Number(new URL(wrong.url).port), "127.0.0.1");
    socket.write("CONNECT api.real.test:443 HTTP/1.1\r\nHost: api.real.test:443\r\n\r\n");
    let reply = "";
    for await (const c of socket) reply += c;
    expect(reply).toMatch(/^HTTP\/1\.1 502 Bad Gateway\r\n/);
    expect(reply).toContain("refused the credentials in its URL (407)");
    expect(wrong.failures.get("api.real.test")).toMatch(/upstream proxy http:\/\/jane:\*\*\*@127\.0\.0\.1:\d+ \(HTTPS_PROXY\) refused the credentials/);
  } finally {
    await wrong.close();
  }
});

test("a recorded request goes through when the handshake's answer is there before the request is", async () => {
  const leaf = corp.leaf("api.recorded.test");
  // On a thread of its own, so that it answers while this one is busy.
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads"); const net = require("node:net"); const tls = require("node:tls");
     const server = net.createServer((socket) => socket.on("error", () => {}).once("data", () => {
       const secure = new tls.TLSSocket(socket, { isServer: true, ...workerData });
       secure.on("error", () => {}).once("data", () => secure.end("HTTP/1.1 200 OK\\r\\ncontent-length: 2\\r\\nconnection: close\\r\\n\\r\\nok"));
       socket.write("HTTP/1.1 200 Connection Established\\r\\n\\r\\n");
     }));
     server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));`,
    { eval: true, workerData: { key: leaf.key.export({ type: "pkcs8", format: "pem" }), cert: leaf.pem } },
  );
  const connect = tls.connect;
  const busy = vi.spyOn(tls, "connect").mockImplementation(((...args: Parameters<typeof connect>) => {
    const socket = connect(...args);
    for (const until = Date.now() + 100; Date.now() < until; );
    return socket;
  }) as typeof connect);
  try {
    const port = await new Promise<number>((r) => worker.once("message", r));
    const res = await send(new URL("https://api.recorded.test/v1"), { method: "GET", headers: new Headers() }, Upstream.from({ HTTPS_PROXY: `http://127.0.0.1:${port}` }), [corp.pem]);
    expect([res.status, res.body.toString()]).toEqual([200, "ok"]);
    expect(busy).toHaveBeenCalledOnce();
  } finally {
    busy.mockRestore();
    await worker.terminate();
  }
});

test("a run with network.proxy and network.ca: unstubbed calls and recordings go through the company proxy", async () => {
  const { runFixture } = await import("../support/run-fixture.js");
  const { readRecordings } = await import("../../src/stubs/recording.js");
  const recordings = path.join(dir, "recorded.yaml");
  const before = proxy.seen.length;
  const run = await runFixture("corporate", {
    env: { CORP_PROXY: proxy.url.replace("//", "//jane:s3cret@"), CORP_CA: path.join(dir, "corp.pem"), RECORDINGS_FILE: recordings, SLICETEST_RECORD: "recorded" },
  });
  expect([...run.tests].filter(([, t]) => t.status !== "passed")).toEqual([]);
  expect(run.tests.size).toBe(3);
  const seen = proxy.seen.slice(before);
  expect(seen).toEqual(expect.arrayContaining(["api.real.test:443", "api.recorded.test:443"]));
  expect(seen.some((s) => s.includes("weather"))).toBe(false);
  expect(await readRecordings(recordings)).toEqual([
    {
      request: { method: "GET", path: "/items" },
      response: { status: 200, headers: { "content-type": "application/json" }, json: { via: "company-proxy (inspected)", host: "api.recorded.test", path: "/v1/items" } },
    },
  ]);
}, 200_000);

test("without network.proxy, a run uses HTTPS_PROXY from its environment", async () => {
  const { runFixture } = await import("../support/run-fixture.js");
  const before = proxy.seen.length;
  const run = await runFixture("corporate", {
    env: { CORP_PROXY: "", HTTPS_PROXY: proxy.url.replace("//", "//jane:s3cret@"), https_proxy: "", CORP_CA: path.join(dir, "corp.pem") },
    args: ["-t", "company proxy, whose CA"],
  });
  expect([...run.tests].filter(([, t]) => t.status === "failed")).toEqual([]);
  expect(proxy.seen.slice(before)).toEqual(["api.real.test:443"]);
}, 200_000);

test("a network.ca file that isn't there fails the run before any app starts, naming the key", async () => {
  const { runFailingFixture } = await import("../support/run-fixture.js");
  const output = await runFailingFixture("corporate", { CORP_PROXY: proxy.url, CORP_CA: path.join(dir, "no-such.pem") });
  expect(output).toMatch(/slicetest: network\.ca: can't read .*no-such\.pem: ENOENT/);
}, 200_000);
