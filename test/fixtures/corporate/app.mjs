import http from "node:http";

// Calls a host no stub answers (it goes on through the company proxy), a hard-coded stubbed
// host, and a recording stub whose upstream is behind the same proxy.
const get = async (url) => {
  const r = await fetch(url);
  return { status: r.status, body: await r.json() };
};
http
  .createServer(async (req, res) => {
    try {
      const url = req.url === "/real" ? "https://api.real.test/hello" : req.url === "/stubbed" ? "https://api.weather.test/now" : `${process.env.RECORDED_URL}/items`;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(await get(url)));
    } catch (e) {
      res.writeHead(502, { "content-type": "text/plain" }).end(String(e.cause ?? e));
    }
  })
  .listen(Number(process.env.PORT), "127.0.0.1", () => console.log("app ready"));
