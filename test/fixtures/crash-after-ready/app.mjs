import http from "node:http";
// Like a Spring app whose CommandLineRunner fails: it answers the readiness check, then stops serving
// and exits, before the scenario's first request.
const server = http.createServer((req, res) => {
  res.writeHead(200).end("ok");
  if (req.url === "/ready") {
    console.error("runner failed: relation \"users\" does not exist");
    server.close();
    server.closeAllConnections();
    setTimeout(() => process.exit(1), 300);
  }
});
server.listen(Number(process.env.PORT), "127.0.0.1");
