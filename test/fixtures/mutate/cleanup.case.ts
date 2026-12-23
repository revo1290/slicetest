import { createServer } from "node:http";
import { once } from "node:events";
import { expect, onTestFinished } from "vitest";
import { scenario } from "slicetest";

let port = 0;

scenario("closes its own server when it is through", async ({ http }) => {
  const server = createServer((_, res) => res.end());
  onTestFinished(() => void server.close());
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  // The same port every time, as one the app has in its config would be.
  port = (server.address() as { port: number }).port;
  expect((await http.get("/greeting")).json).toEqual({ hello: "world" });
});
