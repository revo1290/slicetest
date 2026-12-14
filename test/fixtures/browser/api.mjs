// The backend under test: JSON only, no HTML. The page in web.mjs reaches it through API_URL.
import http from "node:http";
import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync(process.env.DATABASE_PATH);
db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = OFF");

const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

http
  .createServer(async (req, res) => {
    const route = `${req.method} ${new URL(req.url, "http://localhost").pathname}`;
    if (route === "GET /") return send(res, 200, { service: "api" });
    if (route === "GET /api/polls") return send(res, 200, db.prepare("SELECT id, title FROM polls ORDER BY id").all());
    if (route === "POST /api/polls") {
      let text = "";
      for await (const chunk of req) text += chunk;
      const { title } = JSON.parse(text || "{}");
      if (!title) return send(res, 400, { error: "title is required" });
      const slack = await fetch(`${process.env.SLACK_URL}/hook`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: `New poll: ${title}` }) });
      if (!slack.ok) return send(res, 502, { error: "couldn't notify Slack" });
      const { lastInsertRowid } = db.prepare("INSERT INTO polls (title) VALUES (?)").run(title);
      return send(res, 201, { id: Number(lastInsertRowid) });
    }
    send(res, 404, { error: "not found" });
  })
  .listen(Number(process.env.PORT), "127.0.0.1", () => console.log("api ready"));
