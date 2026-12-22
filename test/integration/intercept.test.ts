import { execFile } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, test } from "vitest";
import { Interceptor } from "../../src/network/intercept.js";
import { Authority } from "../../src/network/x509.js";

const exec = promisify(execFile);

// Answers with what it was asked, so a test sees the host and path the client used.
const stub = http.createServer((req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ host: req.headers.host, path: req.url })));
let interceptor: Interceptor;

beforeAll(async () => {
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  const port = (stub.address() as net.AddressInfo).port;
  interceptor = await Interceptor.start(new Map([["api.weather.test", { attach: (s: net.Socket) => stub.emit("connection", s), port }]]));
});
afterAll(async () => {
  await interceptor.close();
  stub.close();
});

/** Runs a client in a child process with the environment the app would get. Async: the proxy lives in this process. */
async function client(cmd: string, args: string[]) {
  const { stdout } = await exec(cmd, args, { env: { ...process.env, ...interceptor.env() }, timeout: 60_000 });
  return JSON.parse(stdout.trim().split("\n").at(-1)!);
}
const available = async (cmd: string, args: string[]) => exec(cmd, args).then(() => true, () => false);

test("the CA and host certificates pass strict verification", () => {
  const ca = new Authority();
  const caCert = new X509Certificate(ca.pem);
  const leaf = new X509Certificate(ca.leaf("api.github.com").pem);

  expect(caCert.ca).toBe(true);
  expect(leaf.checkIssued(caCert) && leaf.verify(caCert.publicKey)).toBe(true);
  expect(leaf.checkHost("api.github.com")).toBe("api.github.com");
  expect(leaf.checkHost("github.com")).toBeUndefined();
  expect(ca.leaf("api.github.com")).toBe(ca.leaf("api.github.com"));
});

test("the loopback proxy writes a certificate and trust stores, then removes its temporary directory", async () => {
  const proxy = await Interceptor.start(new Map());
  const { dir, ca, bundle } = proxy.files;
  try {
    expect(new URL(proxy.url).hostname).toBe("127.0.0.1");
    expect(path.resolve(path.dirname(dir))).toBe(path.resolve(os.tmpdir()));
    expect(path.basename(dir)).toMatch(/^slicetest-intercept-/);
    expect((await readdir(dir)).sort()).toEqual(["ca-bundle.pem", "ca.pem", "extra-ca.pem", "truststore.p12"]);
    const certificate = await readFile(ca, "utf8");
    expect(certificate).toBe(await readFile(interceptor.files.ca, "utf8"));
    expect(certificate.trim()).toMatch(/^-----BEGIN CERTIFICATE-----[\sA-Za-z0-9+/=]+-----END CERTIFICATE-----$/);
    expect(new X509Certificate(certificate).ca).toBe(true);
    expect(await readFile(bundle, "utf8")).not.toMatch(/BEGIN .*PRIVATE KEY/);
  } finally {
    await proxy.close();
  }
  await expect(readdir(dir)).rejects.toMatchObject({ code: "ENOENT" });
});

test("Node's fetch reaches the stub for an intercepted host, over HTTPS and plain HTTP", async () => {
  const fetchIt = (url: string) => client(process.execPath, ["-e", `fetch(${JSON.stringify(url)}).then(r => r.text()).then(console.log)`]);

  expect(await fetchIt("https://api.weather.test/v1/now?city=tokyo")).toEqual({ host: "api.weather.test", path: "/v1/now?city=tokyo" });
  expect(await fetchIt("http://api.weather.test/v1/now")).toEqual({ host: "api.weather.test", path: "/v1/now" });
});

test.runIf(await available("python3", ["--version"]))("Python's urllib trusts the test CA through SSL_CERT_FILE", async () => {
  const py = "import urllib.request; print(urllib.request.urlopen('https://api.weather.test/v1/now').read().decode())";
  expect(await client("python3", ["-c", py])).toEqual({ host: "api.weather.test", path: "/v1/now" });
}, 30_000);

test.runIf(await available("java", ["-version"]))("the JVM trusts the certificate-only PKCS#12 store and uses the proxy", async () => {
  const dir = path.join(os.tmpdir(), `slicetest-java-${process.pid}`);
  const source = path.join(dir, "Probe.java");
  await (await import("node:fs/promises")).mkdir(dir, { recursive: true });
  await (await import("node:fs/promises")).writeFile(
    source,
    `import java.net.*; import java.net.http.*; import java.io.*; import java.security.*;
public class Probe { public static void main(String[] a) throws Exception {
  var store = KeyStore.getInstance("PKCS12");
  try (var input = new FileInputStream(System.getProperty("javax.net.ssl.trustStore"))) {
    store.load(input, null);
  }
  if (!store.isCertificateEntry("slicetest-ca")) throw new IllegalStateException("Missing test CA");
  for (var aliases = store.aliases(); aliases.hasMoreElements();) {
    if (!store.isCertificateEntry(aliases.nextElement())) throw new IllegalStateException("Unexpected non-certificate entry");
  }
  var u = URI.create("https://api.weather.test/v1/now");
  var c = (HttpURLConnection) u.toURL().openConnection();
  String one = new String(c.getInputStream().readAllBytes());
  String two = HttpClient.newHttpClient().send(HttpRequest.newBuilder(u).build(), HttpResponse.BodyHandlers.ofString()).body();
  System.out.println(one.equals(two) ? two : "different: " + one + " / " + two);
} }`,
  );
  expect(await client("java", [source])).toEqual({ host: "api.weather.test", path: "/v1/now" });
}, 120_000); // compiling and starting the JVM takes several seconds on CI

test("other hosts are tunnelled untouched and listed", async () => {
  // A TLS server standing in for some real API on the internet.
  const ca = new Authority();
  const real = tls.createServer({ key: ca.leaf("localhost").key.export({ type: "pkcs8", format: "pem" }), cert: ca.leaf("localhost").pem }, (s) => s.end("real"));
  await new Promise<void>((r) => real.listen(0, "127.0.0.1", r));
  const port = (real.address() as net.AddressInfo).port;

  const proxy = net.connect(Number(new URL(interceptor.url).port), "127.0.0.1");
  proxy.write(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
  await new Promise((r) => proxy.once("data", r));
  const secure = tls.connect({ socket: proxy, servername: "localhost", ca: ca.pem });
  const body = await new Promise<string>((resolve) => secure.on("data", (d) => resolve(String(d))));

  expect(body).toBe("real");
  expect(secure.getPeerCertificate().subject.CN).toBe("localhost");
  expect([...interceptor.passedThrough]).toContain("127.0.0.1");
  secure.destroy();
  real.close();
});

test("the environment covers the common runtimes, keeps an existing JAVA_TOOL_OPTIONS and bypasses localhost", async () => {
  const env = interceptor.env({ JAVA_TOOL_OPTIONS: "-Xmx256m" });

  expect(env).toMatchObject({ HTTPS_PROXY: interceptor.url, https_proxy: interceptor.url, NODE_USE_ENV_PROXY: "1", NO_PROXY: "localhost,127.0.0.1,::1" });
  expect(env.JAVA_TOOL_OPTIONS).toMatch(/^-Xmx256m -Dhttp\.proxyHost=127\.0\.0\.1 /);
  expect(env.JAVA_TOOL_OPTIONS).toContain(`-Djavax.net.ssl.trustStore=${interceptor.files.trustStore}`);
  const bundle = await readFile(env.SSL_CERT_FILE!, "utf8");
  expect(bundle.startsWith(await readFile(env.NODE_EXTRA_CA_CERTS!, "utf8"))).toBe(true);
  expect(bundle.match(/BEGIN CERTIFICATE/g)!.length).toBe(tls.rootCertificates.length + 1);
});

test("offline refuses hosts no stub answers, over CONNECT and plain HTTP, and lists them", async () => {
  interceptor.offline = true;
  try {
    const port = Number(new URL(interceptor.url).port);
    const proxy = net.connect(port, "127.0.0.1");
    proxy.write("CONNECT api.real.test:443 HTTP/1.1\r\nHost: api.real.test:443\r\n\r\n");
    expect(String(await new Promise((r) => proxy.once("data", r)))).toMatch(/^HTTP\/1\.1 403/);
    proxy.destroy();

    const plain = await new Promise<http.IncomingMessage>((resolve) => http.get({ host: "127.0.0.1", port, path: "http://plain.real.test/x" }, resolve));
    expect(plain.statusCode).toBe(403);
    // Stubbed hosts still work.
    expect(await client(process.execPath, ["-e", "fetch('https://api.weather.test/ok').then(r => r.text()).then(console.log)"])).toEqual({ host: "api.weather.test", path: "/ok" });
    expect([...interceptor.blocked]).toEqual(["api.real.test", "plain.real.test"]);
  } finally {
    interceptor.offline = false;
    interceptor.blocked.clear();
  }
});

test("offline explains package registries: the build tool starting the app is downloading", async () => {
  const { blockedHint } = await import("../../src/runner/startup.js");

  expect(blockedHint(["api.lu.ma"])).toBe("slicetest: offline: the app tried to reach api.lu.ma, which no stub answers. Add it to a stub's `hosts` (or remove `offline`).");
  expect(blockedHint(["repo.maven.apache.org", "api.lu.ma"])).toContain("repo.maven.apache.org is a package registry: the command that starts the app");
}, 30_000);

test("Node agents that libraries make themselves go through the proxy too (the preload)", async () => {
  // Like the Stripe SDK: its own keep-alive agent rather than the default one.
  const code = `const https = require("https"); const agent = new https.Agent({ keepAlive: true });
https.get("https://api.weather.test/agent", { agent }, (r) => { let b = ""; r.on("data", (d) => (b += d)); r.on("end", () => { console.log(b); agent.destroy(); }); });`;
  expect(await client(process.execPath, ["-e", code])).toEqual({ host: "api.weather.test", path: "/agent" });
  expect(interceptor.env({ NODE_OPTIONS: "--max-old-space-size=512" }).NODE_OPTIONS).toMatch(/^--max-old-space-size=512 --require .*preload[\\/]node-proxy\.cjs$/);
});

test("the preload leaves agents that pick their own connections alone (agent-base: https-proxy-agent, gaxios)", async () => {
  // agent-base 7's shape: \`protocol\` reads state that its constructor sets only after super() returns.
  const code = `const http = require("http"); const https = require("https"); const net = require("net"); const tls = require("tls");
const S = Symbol("state");
class ProxyAgent extends http.Agent {
  get protocol() { return this[S].protocol ?? "https:"; }
  set protocol(v) { if (this[S]) this[S].protocol = v; }
  constructor(proxy) { super(); this[S] = {}; this.proxy = new URL(proxy); }
  createConnection(options, cb) {
    const socket = net.connect(Number(this.proxy.port), this.proxy.hostname, () => {
      socket.write("CONNECT " + options.host + ":443 HTTP/1.1\\r\\nhost: " + options.host + ":443\\r\\n\\r\\n");
      socket.once("data", () => {
        const secure = tls.connect({ socket, servername: options.host });
        // An app busy with something else: the stub's half of the handshake is there before the request is.
        for (const until = Date.now() + 100; Date.now() < until; );
        cb(null, secure);
      });
    });
  }
}
const agent = new ProxyAgent(process.env.HTTPS_PROXY);
https.get("https://api.weather.test/own-agent", { agent }, (r) => { let b = ""; r.on("data", (d) => (b += d)); r.on("end", () => console.log(b)); });`;
  expect(await client(process.execPath, ["-e", code])).toEqual({ host: "api.weather.test", path: "/own-agent" });
});

test("the JVM trust store leaves out certificates the JVM can't load, which would make it unreadable", async () => {
  const { createPublicKey } = await import("node:crypto");
  const { javaReadable } = await import("../../src/network/intercept.js");
  const ca = new Authority();
  // Like a bundled root of some Node builds, whose RSA key Java rejects ("RSA keys must be at least 512 bits long").
  const tiny = createPublicKey({ key: { kty: "RSA", n: Buffer.alloc(32, 0xff).toString("base64url"), e: "AQAB" }, format: "jwk" });
  expect(javaReadable(ca.certify("tiny.test", tiny))).toBeUndefined();
  expect(javaReadable(ca.pem)).toEqual(ca.der);
  expect(javaReadable("not a certificate")).toBeUndefined();
});
