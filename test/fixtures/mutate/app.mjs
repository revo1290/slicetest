import http from "node:http";
import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync(process.env.DB_PATH);
db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON");
let visits = 0;
let quota = 0;

async function handle(req) {
  let body = "";
  for await (const chunk of req) body += chunk;
  const id = Number(/\/orders\/(\d+)/.exec(req.url)?.[1]);
  if (req.url === "/visits") return [200, { visits: ++visits }];
  // Runs out for good, as an in-memory rate limit does within its window.
  if (req.url === "/quota") return ++quota > 3 ? [429, { error: "slow down" }] : [200, {}];
  if (req.url === "/greeting") return [200, { hello: "world" }];
  if (req.url === "/session") return [200, { password: `pw-${++visits}` }];
  if (req.url === "/page") return [200, "<h1>Orders</h1>"];
  if (req.method === "POST" && req.url === "/orders") {
    const { item, qty } = JSON.parse(body);
    if (!item) return [400, { error: "item is required" }];
    const now = new Date().toISOString();
    const { lastInsertRowid } = db.prepare("INSERT INTO orders (item, qty, status, created_at) VALUES (?, ?, 'new', ?)").run(item, qty, now);
    db.prepare("INSERT INTO lines (order_id, note) VALUES (?, ?)").run(lastInsertRowid, `first of ${item}`);
    const paid = await fetch(`${process.env.PAY_URL}/charges`, { method: "POST", body: new URLSearchParams({ item, amount: String(qty * 100) }) });
    if (!paid.ok) return [502, { error: "not paid" }];
    return [201, { id: Number(lastInsertRowid), item, createdAt: now }];
  }
  if (req.method === "POST") {
    db.prepare("UPDATE orders SET status = 'paid' WHERE id = ?").run(id);
    return [204];
  }
  if (req.method === "DELETE") {
    db.prepare("DELETE FROM lines WHERE order_id = ?").run(id);
    db.prepare("DELETE FROM orders WHERE id = ?").run(id);
    return [204];
  }
  return [200, { items: db.prepare("SELECT id, item FROM orders ORDER BY id").all() }];
}

http
  .createServer(async (req, res) => {
    const [status, body] = await handle(req);
    res.writeHead(status, { "content-type": typeof body === "string" ? "text/html" : "application/json" });
    res.end(body === undefined || typeof body === "string" ? body : JSON.stringify(body));
  })
  .listen(Number(process.env.PORT), "127.0.0.1", () => console.log("fixture ready"));
