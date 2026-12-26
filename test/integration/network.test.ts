import { X509Certificate } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import zlib from "node:zlib";
import { afterAll, beforeAll, expect, test } from "vitest";
import { connectVia, javaOptions, NoProxy, parseProxy, send, trustedCertificates, Upstream } from "../../src/network/network.js";
import { Authority, pkcs12TrustStore } from "../../src/network/x509.js";
import { startUpstreamProxy } from "../support/upstream-proxy.mjs";

const corp = new Authority("Example Corp Root CA");
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-network-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

test("a NO_PROXY list matches names with their subdomains, wildcards, ports, addresses and CIDR ranges", () => {
  const list = new NoProxy(["internal.example.com", ".corp.example", "*.svc.local", "git.example.org:8443", "10.0.0.0/8", "192.168.1.5", "[::1]", "fd00::/8", " "]);
  expect(list.matches("internal.example.com", 443)).toBe(true);
  expect(list.matches("api.internal.example.com", 443)).toBe(true);
  expect(list.matches("notinternal.example.com", 443)).toBe(false);
  expect(list.matches("corp.example", 443)).toBe(true);
  expect(list.matches("wiki.corp.example", 80)).toBe(true);
  expect(list.matches("db.svc.local", 5432)).toBe(true);
  expect(list.matches("git.example.org", 8443)).toBe(true);
  expect(list.matches("git.example.org", 443)).toBe(false);
  expect(list.matches("10.20.30.40", 443)).toBe(true);
  expect(list.matches("11.0.0.1", 443)).toBe(false);
  expect(list.matches("192.168.1.5", 80)).toBe(true);
  expect(list.matches("::1", 80)).toBe(true);
  expect(list.matches("[fd12::1]", 80)).toBe(true);
  expect(list.matches("API.Internal.Example.com.", 443)).toBe(true);
  expect(new NoProxy(["*"]).matches("anything.test", 1)).toBe(true);
});

test("the upstream proxy comes from the environment, or from network.proxy / noProxy, which replace it", () => {
  const env = { HTTPS_PROXY: "http://proxy.corp:8080", http_proxy: "plain.corp:3128", NO_PROXY: "internal.corp, 10.0.0.0/8" };
  const up = Upstream.from(env);
  expect(up.for("api.github.com", 443, "https")).toMatchObject({ host: "proxy.corp", port: 8080, source: "HTTPS_PROXY" });
  expect(up.for("api.github.com", 80, "http")).toMatchObject({ host: "plain.corp", port: 3128, source: "http_proxy" });
  expect(up.for("wiki.internal.corp", 443, "https")).toBeUndefined();
  expect(up.for("10.1.2.3", 443, "https")).toBeUndefined();
  // Loopback is never sent to a proxy, whatever NO_PROXY says.
  for (const host of ["localhost", "app.localhost", "127.0.0.1", "127.9.9.9", "::1", "[::1]"]) expect(up.for(host, 443, "https")).toBeUndefined();

  const configured = Upstream.from(env, { proxy: "http://other:9000", noProxy: ["api.github.com"] });
  expect(configured.for("example.com", 80, "http")).toMatchObject({ host: "other", port: 9000, source: "network.proxy" });
  expect(configured.for("api.github.com", 443, "https")).toBeUndefined();
  expect(configured.for("wiki.internal.corp", 443, "https")).toMatchObject({ host: "other" });
  expect(Upstream.from(env, { proxy: false }).any).toBeUndefined();
  expect(Upstream.from({}).any).toBeUndefined();
});

test("a proxy URL's credentials become Basic authorization and stay out of messages", () => {
  const p = parseProxy("http://jane%40corp:p%3Ass@proxy.corp:8080", "HTTPS_PROXY");
  expect(p.auth).toBe(`Basic ${Buffer.from("jane@corp:p:ss").toString("base64")}`);
  expect(p.display).toBe("http://jane%40corp:***@proxy.corp:8080");
  expect(parseProxy("https://proxy.corp", "network.proxy")).toMatchObject({ secure: true, port: 443, auth: undefined });
  expect(() => parseProxy("socks5://proxy.corp:1080", "ALL_PROXY")).toThrow(/ALL_PROXY is socks5:\/\/….*not SOCKS/);
  expect(() => parseProxy("http://user:secret@[bad", "HTTPS_PROXY")).toThrow(/HTTPS_PROXY must be a proxy URL.*user:\*\*\*@/);
  expect(() => parseProxy("http://user:p@ss@[bad", "HTTPS_PROXY")).toThrow(/user:\*\*\*@\[bad/);
});

test("a tunnel through the proxy carries the client's bytes; refusals and missing credentials say what to do", async () => {
  const target = http.createServer((_req, res) => res.end("from the target"));
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
  const port = (target.address() as AddressInfo).port;
  const proxy = await startUpstreamProxy({ user: "jane", password: "pw" });
  try {
    const { port: proxyPort } = new URL(proxy.url);
    const withAuth = parseProxy(`http://jane:pw@127.0.0.1:${proxyPort}`, "HTTPS_PROXY");
    const socket = await connectVia(withAuth, "127.0.0.1", port);
    socket.write("GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    let text = "";
    for await (const c of socket) text += c;
    expect(text).toMatch(/from the target$/);
    expect(proxy.seen).toEqual([`127.0.0.1:${port}`]);

    await expect(connectVia(parseProxy(proxy.url, "HTTPS_PROXY"), "127.0.0.1", port)).rejects.toThrow(
      /upstream proxy http:\/\/127\.0\.0\.1:\d+ \(HTTPS_PROXY\) asks for credentials \(407\)\. Put them in the proxy URL.*Basic.*NTLM, Kerberos and PAC files aren't supported/,
    );
    await expect(connectVia(parseProxy(`http://jane:wrong@127.0.0.1:${proxyPort}`, "network.proxy"), "127.0.0.1", port)).rejects.toThrow(/\(network\.proxy\) refused the credentials in its URL \(407\)/);
  } finally {
    await proxy.close();
    target.close();
  }
  await expect(connectVia(parseProxy("http://127.0.0.1:1", "HTTPS_PROXY"), "example.com", 443)).rejects.toThrow(/can't reach the upstream proxy http:\/\/127\.0\.0\.1:1 \(HTTPS_PROXY\)/);
});

test("send() goes through the proxy and trusts the company CA, following redirects and decompressing like fetch", async () => {
  const proxy = await startUpstreamProxy({ inspect: corp });
  try {
    const up = Upstream.from({ HTTPS_PROXY: proxy.url, HTTP_PROXY: proxy.url });
    const ca = [...tls.rootCertificates, corp.pem];
    const res = await send(new URL("https://api.example.com/v1/items?x=1"), { method: "GET", headers: new Headers({ accept: "application/json" }) }, up, ca);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body.toString())).toEqual({ via: "company-proxy (inspected)", host: "api.example.com", path: "/v1/items?x=1" });
    const plain = await send(new URL("http://plain.example.com/ping"), { method: "GET", headers: new Headers() }, up, ca);
    expect(JSON.parse(plain.body.toString())).toMatchObject({ via: "company-proxy", path: "http://plain.example.com/ping" });
    expect(proxy.seen).toEqual(["api.example.com:443", "http://plain.example.com/ping"]);
    // Without the company CA, the inspected connection doesn't verify.
    await expect(send(new URL("https://api.example.com/"), { method: "GET", headers: new Headers() }, up, tls.rootCertificates)).rejects.toThrow(/certificate/);
  } finally {
    await proxy.close();
  }

  const origin = http.createServer((req, res) => {
    if (req.url === "/old") return res.writeHead(302, { location: "/new" }).end();
    if (req.url === "/form") return res.writeHead(303, { location: "/new" }).end();
    res.writeHead(200, { "content-encoding": "gzip", "content-type": "application/json" }).end(zlib.gzipSync(JSON.stringify({ method: req.method, url: req.url, auth: req.headers.authorization ?? null, ae: req.headers["accept-encoding"] })));
  });
  await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
  try {
    const base = `http://127.0.0.1:${(origin.address() as AddressInfo).port}`;
    const direct = Upstream.from({});
    const res = await send(new URL(`${base}/old`), { method: "GET", headers: new Headers({ authorization: "Bearer t" }) }, direct, tls.rootCertificates);
    expect(JSON.parse(res.body.toString())).toEqual({ method: "GET", url: "/new", auth: "Bearer t", ae: "gzip, deflate, br" });
    expect(res.headers.get("content-encoding")).toBeNull();
    const posted = await send(new URL(`${base}/form`), { method: "POST", headers: new Headers({ "content-type": "application/json" }), body: "{}" }, direct, tls.rootCertificates);
    expect(JSON.parse(posted.body.toString())).toMatchObject({ method: "GET", url: "/new" });
  } finally {
    origin.close();
  }
});

test("the JVM's trust store options are read from JAVA_TOOL_OPTIONS and friends, quoted or not, the last one winning", () => {
  const opts = javaOptions({
    JAVA_TOOL_OPTIONS: '-Xmx1g -Djavax.net.ssl.trustStore=/etc/a -Djavax.net.ssl.trustStorePassword=x "-Djavax.net.ssl.trustStore=C:\\Program Files\\corp\\store.jks"',
    JDK_JAVA_OPTIONS: '-Djavax.net.ssl.trustStorePassword="two words"',
  });
  expect(opts.get("javax.net.ssl.trustStore")).toBe("C:\\Program Files\\corp\\store.jks");
  expect(opts.get("javax.net.ssl.trustStorePassword")).toBe("two words");
});

test("the trust set gathers network.ca, the CA files in the environment, the system store and the JVM's store, without duplicates", async () => {
  const fromEnv = new Authority("Corp CA from NODE_EXTRA_CA_CERTS");
  const fromDir = new Authority("Corp CA from SSL_CERT_DIR");
  const fromJava = new Authority("Corp CA from the JVM");
  const fromSystem = new Authority("Corp CA from the OS");
  await writeFile(path.join(dir, "corp.pem"), corp.pem);
  await writeFile(path.join(dir, "corp.der"), corp.der);
  await writeFile(path.join(dir, "env.pem"), `junk before\n${fromEnv.pem}${tls.rootCertificates[0]}\n`);
  await mkdir(path.join(dir, "certs"), { recursive: true });
  await writeFile(path.join(dir, "certs", "a.pem"), fromDir.pem);
  await writeFile(path.join(dir, "certs", "README"), "not a certificate");
  await writeFile(path.join(dir, "store.p12"), pkcs12TrustStore([{ alias: "corp", der: fromJava.der }]));

  const trust = await trustedCertificates({
    env: {
      NODE_EXTRA_CA_CERTS: path.join(dir, "env.pem"),
      SSL_CERT_FILE: path.join(dir, "env.pem"),
      REQUESTS_CA_BUNDLE: path.join(dir, "missing.pem"),
      SSL_CERT_DIR: path.join(dir, "certs"),
      JAVA_TOOL_OPTIONS: `-Djavax.net.ssl.trustStore=${path.join(dir, "store.p12")} -Djavax.net.ssl.trustStoreType=PKCS12`,
    },
    ca: [{ file: path.join(dir, "corp.pem"), label: "network.ca[0]" }, { file: path.join(dir, "corp.der"), label: "network.ca[1]" }],
    system: () => [fromSystem.pem, corp.pem],
  });
  const names = trust.extra.map((pem) => new X509Certificate(pem).subject.split("\n").at(-1));
  expect(names).toEqual([`CN=${corp.name}`, `CN=${fromEnv.name}`, `CN=${fromDir.name}`, `CN=${fromSystem.name}`, `CN=${fromJava.name}`]);
  expect(trust.sources.map((s) => [s.label, s.count])).toEqual([
    ["network.ca[0]", 1],
    ["network.ca[1]", 1],
    ["NODE_EXTRA_CA_CERTS", 2],
    ["SSL_CERT_FILE", 2],
    ["SSL_CERT_DIR", 1],
    ["the system store", 2],
    ["javax.net.ssl.trustStore", 1],
  ]);
  expect(trust.warnings).toEqual([expect.stringMatching(/^REQUESTS_CA_BUNDLE=.*missing\.pem can't be read \(ENOENT\); left out$/)]);
});

test("a network.ca file that is missing or holds no certificate fails, naming the key", async () => {
  await writeFile(path.join(dir, "empty.pem"), "nothing here");
  await expect(trustedCertificates({ env: {}, ca: [{ file: path.join(dir, "nope.pem"), label: "network.ca[0]" }], system: () => [] })).rejects.toThrow(/network\.ca\[0\]: can't read .*nope\.pem: ENOENT/);
  await expect(trustedCertificates({ env: {}, ca: [{ file: path.join(dir, "empty.pem"), label: "network.ca[2]" }], system: () => [] })).rejects.toThrow(/network\.ca\[2\]: .*empty\.pem has no certificate in it \(expected PEM or DER\)/);
});

test("the JDK's own cacerts is read when no trust store is set, and an unreadable store is a warning that names it", async () => {
  const jdk = path.join(dir, "jdk");
  await mkdir(path.join(jdk, "lib", "security"), { recursive: true });
  await writeFile(path.join(jdk, "lib", "security", "cacerts"), pkcs12TrustStore([{ alias: "corp", der: corp.der }]));
  const trust = await trustedCertificates({ env: { JAVA_HOME: jdk }, system: () => [] });
  expect(trust.sources).toEqual([{ label: "the system store", count: 0 }, { label: "the JDK's cacerts", file: path.join(jdk, "lib", "security", "cacerts"), count: 1 }]);

  await writeFile(path.join(dir, "broken.jks"), "garbage");
  const broken = await trustedCertificates({ env: { JAVA_TOOL_OPTIONS: `-Djavax.net.ssl.trustStore=${path.join(dir, "broken.jks")}` }, system: () => [] });
  expect(broken.warnings).toEqual([`javax.net.ssl.trustStore ${path.join(dir, "broken.jks")}: not a JKS, JCEKS or PKCS#12 trust store. Left out; list the CAs it holds in network.ca to keep them`]);
});

test("an https:// proxy is reached over TLS, trusting the given roots", async () => {
  const proxy = await startUpstreamProxy();
  const leaf = corp.leaf("localhost");
  // TLS in front of the plain proxy, as a proxy at https://proxy.corp:443 would be.
  const front = tls.createServer({ key: leaf.key.export({ type: "pkcs8", format: "pem" }), cert: leaf.pem }, (s) => {
    const back = net.connect(Number(new URL(proxy.url).port), "127.0.0.1");
    s.pipe(back).pipe(s);
    s.on("error", () => back.destroy());
    back.on("error", () => s.destroy());
  });
  await new Promise<void>((r) => front.listen(0, "127.0.0.1", r));
  const target = http.createServer((_req, res) => res.end("over a TLS proxy"));
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
  try {
    const secureProxy = parseProxy(`https://localhost:${(front.address() as AddressInfo).port}`, "network.proxy");
    const port = (target.address() as AddressInfo).port;
    const socket = await connectVia(secureProxy, "127.0.0.1", port, [corp.pem]);
    socket.write("GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    let text = "";
    for await (const c of socket) text += c;
    expect(text).toMatch(/over a TLS proxy$/);
    await expect(connectVia(secureProxy, "127.0.0.1", port, tls.rootCertificates)).rejects.toThrow(/can't reach the upstream proxy https:\/\/localhost:\d+ \(network\.proxy\): .*certificate/);
  } finally {
    front.close();
    target.close();
    await proxy.close();
  }
});
