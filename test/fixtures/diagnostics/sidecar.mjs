import http from "node:http";

http
  .createServer((req, res) => {
    console.log("sidecar: handled ping");
    res.writeHead(200).end("pong");
  })
  .listen(Number(process.env.PORT), "127.0.0.1", () => console.log("sidecar up"));
