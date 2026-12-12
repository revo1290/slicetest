import http from "node:http";

http.createServer((req, res) => res.writeHead(200, { "content-type": "application/json" }).end('{"name":"ada"}')).listen(Number(process.env.PORT), "127.0.0.1", () => console.log("app ready"));
