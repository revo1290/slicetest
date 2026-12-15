import http from "node:http";

// What Clerk's backend SDK does to verify a session token: fetch the keys from its Backend API.
http
  .createServer(async (req, res) => {
    const keys = await fetch(`${process.env.CLERK_API}/v1/jwks`);
    res.writeHead(keys.status, { "content-type": "application/json" }).end(await keys.text());
  })
  .listen(Number(process.env.PORT), "127.0.0.1", () => console.log("app ready"));
