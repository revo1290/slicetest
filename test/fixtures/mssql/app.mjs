import http from "node:http";
import sql from "mssql";

// The app takes the ADO.NET form, as .NET apps and the mssql package read it.
const pool = await new sql.ConnectionPool(process.env.DB_CONNECTION).connect();

http
  .createServer(async (req, res) => {
    const send = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.method === "POST" && req.url === "/posts") {
      let text = "";
      for await (const chunk of req) text += chunk;
      const { authorId, title } = JSON.parse(text);
      // posts has a trigger, so OUTPUT needs INTO; SCOPE_IDENTITY gives the id instead.
      const r = await pool.request().input("a", authorId).input("t", title).query("INSERT INTO posts (author_id, title) VALUES (@a, @t); SELECT CAST(SCOPE_IDENTITY() AS int) AS id");
      return send(201, { id: r.recordset[0].id });
    }
    const publish = req.url.match(/^\/posts\/(\d+)\/publish$/);
    if (req.method === "POST" && publish) {
      await pool.request().input("id", Number(publish[1])).query("UPDATE posts SET published = 1 WHERE id = @id");
      return send(200, { ok: true });
    }
    if (req.url === "/feed") {
      const r = await pool.request().query("SELECT CAST(id AS int) AS id, title, author FROM published_posts ORDER BY id");
      return send(200, r.recordset);
    }
    res.writeHead(200).end("ok");
  })
  .listen(Number(process.env.PORT), "127.0.0.1", () => console.log("app ready"));
