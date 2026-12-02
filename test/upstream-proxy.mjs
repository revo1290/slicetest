/**
 * A company proxy for tests: answers CONNECT and absolute-URL requests, may ask for Basic
 * credentials, and with `inspect` terminates TLS itself with certificates from that CA, as a
 * TLS-inspecting proxy does, answering with what it was asked. Without `inspect` it tunnels.
 */
import http from "node:http";
import net from "node:net";
import tls from "node:tls";

/** Plain JS (types in upstream-proxy.d.mts) so test/*-dist.mjs scripts can use it too. */
export async function startUpstreamProxy(opts = {}) {
  const expected = opts.user ? `Basic ${Buffer.from(`${opts.user}:${opts.password ?? ""}`).toString("base64")}` : undefined;
  const sockets = new Set();
  const answer = (via) => (req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ via, host: req.headers.host, path: req.url }));
  };
  const inner = http.createServer((req, res) => answer(req.socket instanceof tls.TLSSocket ? "company-proxy (inspected)" : "company-proxy")(req, res));
  const server = http.createServer();
  const proxy = {
    url: "",
    seen: [],
    refused: 0,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
      inner.close();
    },
  };
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  const allowed = (req) => !expected || req.headers["proxy-authorization"] === expected;
  server.on("request", (req, res) => {
    if (!allowed(req)) {
      proxy.refused++;
      res.writeHead(407, { "proxy-authenticate": 'Basic realm="corp"' }).end();
      return;
    }
    proxy.seen.push(req.url ?? "");
    answer("company-proxy")(req, res);
  });
  server.on("connect", (req, socket, head) => {
    socket.on("error", () => {});
    if (!allowed(req)) {
      proxy.refused++;
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="corp"\r\ncontent-length: 0\r\n\r\n');
      return;
    }
    proxy.seen.push(req.url ?? "");
    const at = (req.url ?? "").lastIndexOf(":");
    const host = (req.url ?? "").slice(0, at).replace(/^\[|\]$/g, "");
    const port = Number((req.url ?? "").slice(at + 1));
    if (opts.inspect) {
      const inspect = opts.inspect;
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) socket.unshift(head);
      // TLS starts with a handshake record (0x16); anything else is plain HTTP in the tunnel.
      socket.once("readable", () => {
        const first = socket.read(1);
        if (!first) return;
        socket.unshift(first);
        if (first[0] !== 0x16) return inner.emit("connection", socket);
        const leaf = inspect.leaf(host);
        const secure = new tls.TLSSocket(socket, { isServer: true, key: leaf.key.export({ type: "pkcs8", format: "pem" }), cert: leaf.pem, ALPNProtocols: ["http/1.1"] });
        secure.on("error", () => socket.destroy());
        inner.emit("connection", secure);
      });
      return;
    }
    const upstream = net.connect(port, host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    upstream.on("error", () => socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  proxy.url = `http://127.0.0.1:${server.address().port}`;
  return proxy;
}
