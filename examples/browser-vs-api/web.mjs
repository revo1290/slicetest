// The frontend: serves the page and forwards /api/polls to the backend at API_URL, like a dev server's proxy.
import http from "node:http";

const page = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Polls</title></head>
<body>
  <h1>Polls</h1>
  <form id="create">
    <label>Title <input name="title"></label>
    <button>Create</button>
  </form>
  <p id="status"></p>
  <p id="visits"></p>
  <ul id="polls"></ul>
  <script>
    const list = document.getElementById("polls");
    const status = document.getElementById("status");
    async function load() {
      const polls = await (await fetch("/api/polls")).json();
      list.innerHTML = "";
      for (const p of polls) {
        const li = document.createElement("li");
        li.textContent = p.title;
        list.append(li);
      }
      status.textContent = polls.length + " polls";
    }
    document.getElementById("visits").textContent = "stored: " + localStorage.getItem("created");
    document.getElementById("create").addEventListener("submit", async (e) => {
      e.preventDefault();
      const title = new FormData(e.target).get("title");
      const res = await fetch("/api/polls", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) });
      if (!res.ok) {
        console.error("creating the poll failed with " + res.status);
        status.textContent = "Something went wrong";
        return;
      }
      localStorage.setItem("created", title);
      document.cookie = "created=1; path=/";
      await load();
    });
    load();
  </script>
</body>
</html>`;

http
  .createServer(async (req, res) => {
    // Only the path the page calls: a URL built from req.url is what CodeQL reports as request forgery.
    if (req.url === "/api/polls") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const upstream = await fetch(new URL("/api/polls", process.env.API_URL), { method: req.method, headers: { "content-type": req.headers["content-type"] ?? "application/json" }, body: body || undefined });
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      return res.end(await upstream.text());
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(page);
  })
  .listen(Number(process.env.PORT), "127.0.0.1", () => console.log("web ready"));
