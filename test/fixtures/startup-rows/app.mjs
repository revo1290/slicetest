import http from "node:http";
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
// What a Spring ApplicationRunner or a Rails initializer does: a row written before the app answers.
await pool.query("INSERT INTO users (email) VALUES ('admin@example.test') ON CONFLICT DO NOTHING");

http
  .createServer(async (req, res) => {
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM users");
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(rows[0]));
  })
  .listen(Number(process.env.PORT), "127.0.0.1", () => console.log("app ready"));
