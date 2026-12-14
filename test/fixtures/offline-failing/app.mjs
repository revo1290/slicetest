import http from "node:http";
// Calls a host no stub answers, and turns the refusal into a 502 as apps that catch fetch errors do.
http
  .createServer(async (req, res) => {
    const r = await fetch("https://feeds.unstubbed.test/ja.atom").catch(() => null);
    res.writeHead(r?.ok ? 200 : 502).end(r ? String(r.status) : "fetch failed");
  })
  .listen(Number(process.env.PORT), "127.0.0.1", () => console.log("ready"));
