import { expect } from "vitest";
import { scenario } from "slicetest";

scenario("a scenario that only passes the first time", async ({ http }) => {
  expect((await http.get("/visits")).json).toEqual({ visits: 1 });
});

scenario("a snapshot", async ({ http }) => {
  expect((await http.get("/page")).text).toMatchSnapshot();
});
