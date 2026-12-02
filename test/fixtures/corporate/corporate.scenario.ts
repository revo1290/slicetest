import { expect } from "vitest";
import { scenario } from "slicetest";

scenario("a host no stub answers is reached through the company proxy, whose CA comes from network.ca", async ({ http }) => {
  const res = await http.get("/real");

  expect(res.json).toEqual({ status: 200, body: { via: "company-proxy (inspected)", host: "api.real.test", path: "/hello" } });
});

scenario("a stubbed host is still answered by its stub", async ({ http, stub }) => {
  stub("weather").on("GET", "/now").reply(200, { temp: 21 });

  expect((await http.get("/stubbed")).json).toEqual({ status: 200, body: { temp: 21 } });
});

scenario("a recording stub records its upstream through the company proxy", async ({ http }) => {
  const res = await http.get("/recorded");

  expect(res.json).toEqual({ status: 200, body: { via: "company-proxy (inspected)", host: "api.recorded.test", path: "/v1/items" } });
});
