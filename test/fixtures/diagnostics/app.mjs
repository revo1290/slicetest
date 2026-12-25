import http from "node:http";
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
pool.on("error", () => {});

http
  .createServer(async (req, res) => {
    if (req.url === "/crash") {
      console.error("diag: about to crash");
      process.exit(4);
    }
    if (req.url === "/work") {
      console.log("diag: working");
      await pool.query("INSERT INTO jobs (name) VALUES ($1)", ["nightly"]);
      await pool.query("INSERT INTO jobs (name) VALUES ($1)", ["nightly"]);
      await fetch(`${process.env.PAY_URL}/charge`, { method: "POST" });
      await fetch(`${process.env.SIDECAR_URL}/ping`);
      await fetch("https://api.elsewhere.invalid/v1/ping").catch(() => {});
      return res.writeHead(200).end("done");
    }
    if (req.url === "/hang") {
      console.log("diag: waiting on a provider that never answers");
      return;
    }
    res.writeHead(200).end("ok");
  })
  .listen(Number(process.env.PORT), "127.0.0.1", () => console.log("fixture ready"));
