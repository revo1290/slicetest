// Creating a poll also writes a vote and notifies Slack twice: the mistakes a session should make visible.
import http from "node:http";
import pg from "pg";
import { VERSION } from "./version.mjs";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
pool.on("error", () => {});
const slack = (path, text) => fetch(`${process.env.SLACK_URL}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });

async function readJson(req) {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body ? JSON.parse(body) : {};
}

function send(res, status, body) {
  res.writeHead(status, body === undefined ? {} : { "content-type": "application/json" }).end(body === undefined ? undefined : JSON.stringify(body));
}

async function route(req, res) {
  const { pathname } = new URL(req.url, "http://x");
  if (pathname === "/health") return send(res, 200, { ok: true });
  if (pathname === "/version") return send(res, 200, { version: VERSION });
  if (req.method === "POST" && pathname === "/polls") {
    const { title } = await readJson(req);
    console.log(`creating poll ${title}`);
    const { rows } = await pool.query("INSERT INTO polls (title) VALUES ($1) RETURNING id", [title]);
    await pool.query("INSERT INTO votes (poll_id, choice) VALUES ($1, 'a')", [rows[0].id]);
    await slack("/hook", `new poll: ${title}`);
    await slack("/hook", `new poll: ${title}`);
    return send(res, 201, { id: rows[0].id });
  }
  const vote = pathname.match(/^\/polls\/(\d+)\/votes$/);
  if (req.method === "POST" && vote) {
    const { choice } = await readJson(req);
    await pool.query("INSERT INTO votes (poll_id, choice) VALUES ($1, $2)", [vote[1], choice]);
    return send(res, 204);
  }
  const poll = pathname.match(/^\/polls\/(\d+)$/);
  if (req.method === "GET" && poll) {
    const { rows } = await pool.query("SELECT id, title FROM polls WHERE id = $1", [poll[1]]);
    return rows.length ? send(res, 200, rows[0]) : send(res, 404, { error: "not found" });
  }
  if (req.method === "POST" && pathname === "/notify") {
    const r = await slack("/chat.postMessage", "hi");
    return send(res, r.ok ? 204 : 502, r.ok ? undefined : { error: `slack answered ${r.status}` });
  }
  if (req.method === "POST" && pathname === "/crash") {
    // Exits without answering: an answer then a delayed exit raced the report on busy CI runners.
    process.exit(3);
  }
  send(res, 404, { error: "not found" });
}

http.createServer((req, res) => route(req, res).catch((e) => send(res, 500, { error: e.message }))).listen(Number(process.env.PORT), "127.0.0.1");
