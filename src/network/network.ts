/**
 * The network slicetest's own outbound connections go through: the upstream proxy
 * (HTTPS_PROXY / HTTP_PROXY / NO_PROXY, or `network`), and the CAs the machine
 * trusts besides the public roots (a company's TLS-inspecting proxy, internal services).
 */
import { X509Certificate, createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import zlib from "node:zlib";
import { KeystoreError, readTrustStore } from "./keystore.js";

export interface NetworkOptions {
  /**
   * The proxy outbound calls go through, `http://host:port` or `http://user:password@host:port`
   * (sent as Basic). Default: `HTTPS_PROXY` / `HTTP_PROXY` from slicetest's environment.
   * `false` connects directly whatever the environment says.
   */
  proxy?: string | false;
  /** Hosts reached without the proxy (`internal.example.com`, `.corp.example.com`, `10.0.0.0/8`). Default: `NO_PROXY`. */
  noProxy?: string[];
  /** CA certificate files (PEM or DER, relative to the root) trusted on top of the ones found on the machine. */
  ca?: string[];
}

export interface ProxyServer {
  host: string;
  port: number;
  secure: boolean;
  /** `Proxy-Authorization` value, from the URL's user and password. */
  auth?: string;
  /** The URL with the password hidden, for messages. */
  display: string;
  /** Where it was set: `HTTPS_PROXY`, `network.proxy`, … */
  source: string;
}

const LOOPBACK = new net.BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

/** A proxy URL from the environment or the config; `host:port` without a scheme is taken as http. */
export function parseProxy(value: string, source: string): ProxyServer {
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : `http://${value}`);
  } catch {
    throw new Error(`slicetest: ${source} must be a proxy URL such as http://proxy.example.com:8080, got ${JSON.stringify(redactUrl(value))}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`slicetest: ${source} is ${url.protocol.slice(0, -1)}://…; slicetest relays through HTTP(S) proxies only (CONNECT), not SOCKS. Use the company's HTTP proxy, or set network.proxy`);
  }
  const secure = url.protocol === "https:";
  const user = decodeURIComponent(url.username);
  const auth = user || url.password ? `Basic ${Buffer.from(`${user}:${decodeURIComponent(url.password)}`).toString("base64")}` : undefined;
  return {
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port: Number(url.port || (secure ? 443 : 80)),
    secure,
    auth,
    display: `${url.protocol}//${user ? `${encodeURIComponent(user)}${url.password ? ":***" : ""}@` : ""}${url.host}`,
    source,
  };
}

const redactUrl = (s: string) => s.replace(/\/\/([^:/@]*):[^@/]*@/, "//$1:***@");

/** A NO_PROXY list: names (and their subdomains), `*`, IP addresses and CIDR ranges, each optionally with `:port`. */
export class NoProxy {
  readonly #names: { name: string; port?: number }[] = [];
  readonly #ips = new net.BlockList();
  #all = false;

  constructor(readonly entries: readonly string[]) {
    for (const raw of entries) {
      const entry = raw.trim().toLowerCase();
      if (!entry) continue;
      if (entry === "*") {
        this.#all = true;
        continue;
      }
      const cidr = /^\[?([\da-f.:]+)\]?\/(\d+)$/.exec(entry);
      if (cidr && net.isIP(cidr[1]!)) {
        this.#ips.addSubnet(cidr[1]!, Number(cidr[2]), net.isIP(cidr[1]!) === 6 ? "ipv6" : "ipv4");
        continue;
      }
      // "[::1]:8080", "::1", "host:8080", "host".
      const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry) ?? (net.isIP(entry) ? [entry, entry] : /^([^:]+)(?::(\d+))?$/.exec(entry));
      if (!m) continue;
      this.#names.push({ name: m[1]!.replace(/^\*?\./, ""), ...(m[2] ? { port: Number(m[2]) } : {}) });
    }
  }

  matches(host: string, port: number) {
    host = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (this.#all) return true;
    const family = net.isIP(host);
    if (family && this.#ips.check(host, family === 6 ? "ipv6" : "ipv4")) return true;
    return this.#names.some((n) => (n.port === undefined || n.port === port) && (host === n.name || (!family && host.endsWith(`.${n.name}`))));
  }
}

/** Where slicetest sends a connection it makes for the app or a recording stub. */
export class Upstream {
  constructor(
    readonly https: ProxyServer | undefined,
    readonly http: ProxyServer | undefined,
    readonly noProxy: NoProxy,
  ) {}

  /** From `network` and, for what it leaves out, the environment slicetest runs in. */
  static from(env: NodeJS.ProcessEnv, opts: Pick<NetworkOptions, "proxy" | "noProxy"> = {}) {
    const pick = (...names: string[]) => {
      for (const name of names) if (env[name]?.trim()) return { name, value: env[name]!.trim() };
      return undefined;
    };
    const noProxy = new NoProxy(opts.noProxy ?? (pick("no_proxy", "NO_PROXY")?.value.split(/[,\s]+/) ?? []));
    if (opts.proxy === false) return new Upstream(undefined, undefined, noProxy);
    if (opts.proxy !== undefined) {
      const server = parseProxy(opts.proxy, "network.proxy");
      return new Upstream(server, server, noProxy);
    }
    const secure = pick("https_proxy", "HTTPS_PROXY");
    const plain = pick("http_proxy", "HTTP_PROXY");
    return new Upstream(secure && parseProxy(secure.value, secure.name), plain && parseProxy(plain.value, plain.name), noProxy);
  }

  /** The proxy for `host:port`, or undefined to connect directly. A CONNECT to port 80 is plain HTTP inside. */
  for(host: string, port: number, scheme: "http" | "https") {
    const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
    if (bare === "localhost" || bare.endsWith(".localhost") || (net.isIP(bare) && LOOPBACK.check(bare, net.isIP(bare) === 6 ? "ipv6" : "ipv4"))) return undefined;
    if (this.noProxy.matches(bare, port)) return undefined;
    return scheme === "https" ? this.https : this.http;
  }

  get any() {
    return this.https ?? this.http;
  }
}

/** Why a connection through the upstream proxy failed, worded for the person who set it up. */
export class ProxyError extends Error {}

const authority = (host: string, port: number) => `${net.isIP(host) === 6 ? `[${host}]` : host}:${port}`;

/** A socket to the proxy itself, plain or TLS. */
function dial(proxy: ProxyServer, ca: readonly string[] | undefined) {
  return proxy.secure
    ? tls.connect({ host: proxy.host, port: proxy.port, ...(net.isIP(proxy.host) ? {} : { servername: proxy.host }), ...(ca ? { ca: [...ca] } : {}) })
    : net.connect(proxy.port, proxy.host);
}

/** A tunnel to `host:port` through `proxy` (CONNECT), ready for the client's bytes. */
export function connectVia(proxy: ProxyServer, host: string, port: number, ca?: readonly string[], timeout = 30_000): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const target = authority(host, port);
    const socket = dial(proxy, ca);
    let buffered = Buffer.alloc(0);
    const fail = (message: string) => {
      socket.destroy();
      reject(new ProxyError(message));
    };
    const timer = setTimeout(() => fail(`the upstream proxy ${proxy.display} (${proxy.source}) didn't answer CONNECT ${target} within ${timeout / 1000}s`), timeout);
    socket.once("error", (e) => {
      clearTimeout(timer);
      fail(`can't reach the upstream proxy ${proxy.display} (${proxy.source}): ${e.message}`);
    });
    socket.once(proxy.secure ? "secureConnect" : "connect", () => {
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${proxy.auth ? `Proxy-Authorization: ${proxy.auth}\r\n` : ""}\r\n`);
    });
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf("\r\n\r\n");
      if (end < 0) {
        if (buffered.length > 64 * 1024) fail(`the upstream proxy ${proxy.display} (${proxy.source}) sent no HTTP answer to CONNECT ${target}`);
        return;
      }
      clearTimeout(timer);
      socket.off("data", onData);
      const status = /^HTTP\/1\.[01] (\d{3})\s*(.*)/.exec(buffered.subarray(0, end).toString("latin1"));
      const code = Number(status?.[1]);
      if (code >= 200 && code < 300) {
        socket.removeAllListeners("error");
        const rest = buffered.subarray(end + 4);
        if (rest.length) socket.unshift(rest);
        resolve(socket);
      } else if (code === 407) {
        fail(
          `the upstream proxy ${proxy.display} (${proxy.source}) ${proxy.auth ? "refused the credentials in its URL" : "asks for credentials"} (407). ` +
            "Put them in the proxy URL, http://user:password@host:port; slicetest sends them as Basic. NTLM, Kerberos and PAC files aren't supported: run a local proxy that handles them (px, cntlm) and point slicetest at it",
        );
      } else fail(`the upstream proxy ${proxy.display} (${proxy.source}) refused CONNECT ${target}: ${status ? `${status[1]} ${status[2]}`.trim() : "not an HTTP answer"}`);
    };
    socket.on("data", onData);
  });
}

/** TLS inside a tunnel. The same workaround as in preload/node-proxy.cjs, which only the app loads (nodejs/node#68144). */
function tlsOver(tunnel: net.Socket, options: tls.ConnectionOptions) {
  const socket = tls.connect({ ...options, socket: tunnel });
  const handle = (socket as { _handle?: { hasPendingRead?: () => boolean } })._handle;
  const check = handle?.hasPendingRead;
  if (handle && check) {
    handle.hasPendingRead = () => false;
    socket.once("secureConnect", () => (handle.hasPendingRead = check));
  }
  return socket;
}

/** A plain-HTTP request sent to `proxy` with the absolute URL, as proxies expect. */
export function requestVia(proxy: ProxyServer, target: URL, options: http.RequestOptions, ca?: readonly string[]) {
  const headers = { ...(options.headers as http.OutgoingHttpHeaders), ...(proxy.auth ? { "proxy-authorization": proxy.auth } : {}) };
  const opts = { ...options, host: proxy.host, port: proxy.port, path: target.href, headers };
  return proxy.secure ? https.request({ ...opts, ...(ca ? { ca: [...ca] } : {}) }) : http.request(opts);
}

export interface Fetched {
  status: number;
  headers: Headers;
  body: Buffer;
}

/**
 * `fetch` for recording stubs, through the upstream proxy and trusting `ca` (the full root list).
 * Follows redirects and decompresses like fetch, which can't take a proxy without undici.
 */
export async function send(url: URL, init: { method: string; headers: Headers; body?: string | Buffer }, upstream: Upstream, ca: readonly string[], redirects = 20): Promise<Fetched> {
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  const proxy = upstream.for(url.hostname, port, url.protocol === "https:" ? "https" : "http");
  const headers: http.OutgoingHttpHeaders = {};
  init.headers.forEach((v, k) => {
    headers[k] = v;
  });
  headers["accept-encoding"] = "gzip, deflate, br";
  if (init.body !== undefined) headers["content-length"] = Buffer.byteLength(init.body);
  // defaultPort: without an agent it would be 80, and the Host header would carry ":80" for https.
  const options: https.RequestOptions = { method: init.method, headers, agent: false, defaultPort: url.protocol === "https:" ? 443 : 80 };
  let req: http.ClientRequest;
  if (url.protocol === "https:") {
    const tunnel = proxy && (await connectVia(proxy, url.hostname, port, ca));
    const servername = net.isIP(url.hostname) ? undefined : url.hostname;
    // createConnection is only used without an agent (`agent: false` makes one).
    req = https.request(url, {
      ...options,
      ca: [...ca],
      ...(tunnel ? { agent: undefined, createConnection: () => tlsOver(tunnel, { servername, ca: [...ca] }) } : {}),
    });
  } else req = proxy ? requestVia(proxy, url, options, ca) : http.request(url, options);
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    req.once("response", resolve).once("error", reject);
    req.end(init.body);
  });
  const chunks: Buffer[] = [];
  for await (const c of res) chunks.push(c as Buffer);
  const status = res.statusCode ?? 502;
  const out = new Headers();
  for (const [k, v] of Object.entries(res.headers)) for (const value of Array.isArray(v) ? v : v === undefined ? [] : [v]) out.append(k, value);
  const location = out.get("location");
  if ([301, 302, 303, 307, 308].includes(status) && location) {
    if (redirects === 0) throw new Error(`too many redirects from ${url}`);
    const next = new URL(location, url);
    const nextHeaders = new Headers(init.headers);
    const asGet = status === 303 ? init.method !== "HEAD" : (status === 301 || status === 302) && init.method === "POST";
    if (asGet) for (const h of ["content-type", "content-length", "content-encoding", "content-language", "content-location"]) nextHeaders.delete(h);
    if (next.origin !== url.origin) for (const h of ["authorization", "cookie", "proxy-authorization"]) nextHeaders.delete(h);
    return send(next, { method: asGet ? "GET" : init.method, headers: nextHeaders, body: asGet ? undefined : init.body }, upstream, ca, redirects - 1);
  }
  let body = Buffer.concat(chunks);
  const encoding = (out.get("content-encoding") ?? "").trim().toLowerCase();
  if (body.length && encoding) {
    body = encoding === "br" ? zlib.brotliDecompressSync(body) : /gzip/.test(encoding) ? zlib.gunzipSync(body) : encoding === "deflate" ? inflate(body) : body;
    out.delete("content-encoding");
    out.delete("content-length");
  }
  return { status, headers: out, body };
}

/** "deflate" is meant to be zlib-wrapped, but some servers send it raw. */
function inflate(body: Buffer) {
  try {
    return zlib.inflateSync(body);
  } catch {
    return zlib.inflateRawSync(body);
  }
}

export interface TrustSource {
  /** Where it was found: `network.ca`, `SSL_CERT_FILE`, `the system store`, `javax.net.ssl.trustStore`, … */
  label: string;
  file?: string;
  count: number;
}

export interface Trust {
  /** CA certificates (PEM) the machine trusts besides Node's bundled public roots, without duplicates. */
  extra: string[];
  sources: TrustSource[];
  /** Files from the environment that couldn't be read: the run goes on without them. */
  warnings: string[];
}

const PEM_CERT = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/** The certificates in a PEM or DER file; invalid blocks are dropped. */
export function certificatesIn(content: Buffer): string[] {
  const text = content.toString("latin1");
  const blocks = text.match(PEM_CERT);
  const candidates = blocks ?? (text.includes("-----BEGIN") ? [] : [content]);
  return candidates.flatMap((c) => {
    try {
      return [toPem(Buffer.from(new X509Certificate(c).raw))];
    } catch {
      return [];
    }
  });
}

const toPem = (der: Buffer) => `-----BEGIN CERTIFICATE-----\n${der.toString("base64").replace(/.{64}/g, "$&\n").replace(/\n?$/, "\n")}-----END CERTIFICATE-----\n`;
const fingerprint = (pem: string) => {
  try {
    return createHash("sha256").update(new X509Certificate(pem).raw).digest("hex");
  } catch {
    return pem;
  }
};

/** `-Dname=value` options a JVM reads from its environment, last one winning as in the JVM. */
export function javaOptions(env: NodeJS.ProcessEnv) {
  const out = new Map<string, string>();
  for (const name of ["JAVA_TOOL_OPTIONS", "JDK_JAVA_OPTIONS", "_JAVA_OPTIONS"]) {
    for (const m of (env[name] ?? "").matchAll(/(?:"-D([^=\s"]+)=([^"]*)"|-D([^=\s"]+)=(?:"([^"]*)"|(\S*)))/g)) {
      out.set(m[1] ?? m[3]!, m[2] ?? m[4] ?? m[5] ?? "");
    }
  }
  return out;
}

/**
 * Every CA the machine trusts that apps would lose when slicetest points their trust settings
 * at its own files: `network.ca` (a missing one fails the run), the files in NODE_EXTRA_CA_CERTS,
 * SSL_CERT_FILE, REQUESTS_CA_BUNDLE, CURL_CA_BUNDLE and SSL_CERT_DIR, the OS store, and the JVM's trust store.
 */
export async function trustedCertificates(opts: { env?: NodeJS.ProcessEnv; ca?: { file: string; label: string }[]; system?: () => string[] } = {}): Promise<Trust> {
  const env = opts.env ?? process.env;
  const seen = new Set(tls.rootCertificates.map(fingerprint));
  const extra: string[] = [];
  const sources: TrustSource[] = [];
  const warnings: string[] = [];
  const add = (label: string, certs: string[], file?: string) => {
    let count = 0;
    for (const pem of certs) {
      const fp = fingerprint(pem);
      count++;
      if (seen.has(fp)) continue;
      seen.add(fp);
      extra.push(pem);
    }
    sources.push({ label, ...(file ? { file } : {}), count });
  };

  for (const { file, label } of opts.ca ?? []) {
    let content: Buffer;
    try {
      content = await readFile(file);
    } catch (e) {
      throw new Error(`slicetest: ${label}: can't read ${file}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
    }
    const certs = certificatesIn(content);
    if (!certs.length) throw new Error(`slicetest: ${label}: ${file} has no certificate in it (expected PEM or DER)`);
    add(label, certs, file);
  }

  for (const name of ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE"]) {
    const file = env[name]?.trim();
    if (!file) continue;
    try {
      const certs = certificatesIn(await readFile(file));
      if (certs.length) add(name, certs, file);
      else warnings.push(`${name}=${file} has no certificate in it; left out`);
    } catch (e) {
      warnings.push(`${name}=${file} can't be read (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}); left out`);
    }
  }
  for (const dir of (env.SSL_CERT_DIR ?? "").split(process.platform === "win32" ? ";" : ":").filter(Boolean)) {
    try {
      const certs: string[] = [];
      for (const name of await readdir(dir)) certs.push(...(await readFile(path.join(dir, name)).then(certificatesIn, () => [])));
      add("SSL_CERT_DIR", certs, dir);
    } catch (e) {
      warnings.push(`SSL_CERT_DIR=${dir} can't be read (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}); left out`);
    }
  }

  const system = opts.system ?? systemCertificates;
  add("the system store", system());

  const java = javaOptions(env);
  const store = java.get("javax.net.ssl.trustStore");
  const javaHome = env.JAVA_HOME?.trim();
  const defaults = javaHome ? ["lib/security/jssecacerts", "lib/security/cacerts", "jre/lib/security/jssecacerts", "jre/lib/security/cacerts"].map((f) => path.join(javaHome, f)) : [];
  const file = store && store !== "NONE" ? store : defaults.find((f) => existsSync(f));
  if (file) {
    const label = store ? "javax.net.ssl.trustStore" : "the JDK's cacerts";
    const password = java.get("javax.net.ssl.trustStorePassword");
    try {
      const certs = readTrustStore(await readFile(file), [...(password !== undefined ? [password] : []), "changeit", ""]).map(toPem);
      add(label, certs, file);
    } catch (e) {
      const why = e instanceof KeystoreError ? e.message : (e as NodeJS.ErrnoException).code ?? (e as Error).message;
      warnings.push(`${label} ${file}: ${why}. Left out; list the CAs it holds in network.ca to keep them`);
    }
  }
  return { extra, sources, warnings };
}

/** The OS's trust store (Windows, macOS keychain, the OpenSSL directories on Linux), on Node.js 22.15+ / 23.10+; older
 * versions read the usual Linux bundle files. */
function systemCertificates(): string[] {
  const get = (tls as { getCACertificates?: (type: string) => string[] }).getCACertificates;
  if (get) {
    try {
      return get("system");
    } catch {
      return [];
    }
  }
  if (process.platform === "win32" || process.platform === "darwin") return [];
  for (const file of ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/ca-bundle.pem", "/etc/ssl/cert.pem"]) {
    if (existsSync(file)) {
      try {
        return certificatesIn(readFileSync(file));
      } catch {
        return [];
      }
    }
  }
  return [];
}

/** The upstream proxy and the machine's CAs for a run: `network` from the config, the rest from `env`. */
export async function machineNetwork(root: string, opts: NetworkOptions, env: NodeJS.ProcessEnv = process.env) {
  const upstream = Upstream.from(env, opts);
  const trust = await trustedCertificates({ env, ca: (opts.ca ?? []).map((file) => ({ file: path.resolve(root, file), label: "network.ca" })) });
  return { upstream, trust, roots: [...tls.rootCertificates, ...trust.extra] };
}

/** Whether a run connects anywhere for the app (intercepted hosts, `offline`, Neon) or for a recording stub. */
export function needsNetwork(opts: { intercept: Record<string, string>; offline: boolean; db: { neon?: boolean }; recordings: Record<string, { record: boolean }> }) {
  return Object.keys(opts.intercept).length > 0 || opts.offline || !!opts.db.neon || Object.values(opts.recordings).some((r) => r.record);
}
