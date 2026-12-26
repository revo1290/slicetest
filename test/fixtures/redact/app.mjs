// An app that handles credentials everywhere slicetest looks: bodies, rows, logs, headers and stub calls.
import http from "node:http";
import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync(process.env.DATABASE_PATH);
db.exec("PRAGMA busy_timeout = 5000");
const TOKEN = ["tok", "S3CRET", "issued"].join("-");

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
}

async function route(req, res) {
  const { pathname } = new URL(req.url, "http://x");
  if (pathname === "/health") return send(res, 200, { ok: true });
  let text = "";
  for await (const chunk of req) text += chunk;
  if (req.method === "POST" && pathname === "/login") {
    const { email, password } = JSON.parse(text);
    console.log(`login ${email} password=${password} token=${TOKEN}`);
    console.log(`DB_PASSWORD=pw-S3CRET-env`);
    console.log(`password: two S3CRET-words`);
    console.log(`config {"github_token":"tok-S3CRET-github","privateToken":"tok-S3CRET-private"}`);
    console.log(`connect postgres://app:p@S3CRET-url@db.invalid/app`);
    const { lastInsertRowid } = db.prepare("INSERT INTO users (email, password_hash, api_token, ssn) VALUES (?, ?, ?, ?)").run(email, `hash-${password}`, TOKEN, "S3CRET-ssn");
    await fetch(`${process.env.SLACK_URL}/hook?api_key=S3CRET-query`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer S3CRET-outbound-1" },
      body: JSON.stringify({ text: "signed in", client_secret: "S3CRET-client" }),
    });
    return send(res, 200, { id: Number(lastInsertRowid), access_token: TOKEN }, { "set-cookie": "sid=S3CRET-cookie; Path=/" });
  }
  if (pathname === "/me") {
    return req.headers.authorization === `Bearer ${TOKEN}` ? send(res, 200, { email: "ann@example.test" }) : send(res, 401, { error: "bad token" });
  }
  send(res, 404, { error: "not found" });
}

http.createServer((req, res) => route(req, res).catch((e) => send(res, 500, { error: e.message }))).listen(Number(process.env.PORT), "127.0.0.1");
