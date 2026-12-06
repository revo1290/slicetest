import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const spec = readFileSync(new URL("./openapi.yaml", import.meta.url));
createServer((req, res) => {
  if (req.url === "/openapi.yaml") return res.end(spec);
  if (req.url === "/items/1") return res.writeHead(200).end("item");
  if (req.url === "/items/gone") return res.writeHead(410).end("gone");
  if (req.url === "/health") return res.writeHead(204).end();
  return res.writeHead(404).end("missing");
}).listen(Number(process.env.PORT), "127.0.0.1", () => console.log("ready"));
