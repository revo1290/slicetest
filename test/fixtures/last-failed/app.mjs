import http from "node:http";
if (process.env.LAST_FAILED_CRASH) process.exit(3);
// /maybe answers 201 once the test says the bug is fixed.
http
  .createServer((req, res) => res.writeHead(req.url === "/maybe" && process.env.LAST_FAILED_FIXED ? 201 : 200).end(req.url))
  .listen(Number(process.env.PORT), "127.0.0.1", () => console.log("ready"));
