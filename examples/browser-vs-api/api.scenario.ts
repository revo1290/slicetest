import { expect } from "vitest";
import { scenario } from "slicetest";

// The same check as browser.scenario.ts, over HTTP: what the page's form sends, and what the list shows after.
const runs = Array.from({ length: Number(process.env.MEASURE_SCENARIOS ?? 10) }, (_, i) => i + 1);

scenario.each(runs)("creating a poll stores it and notifies Slack, over HTTP (%i)", async (_, { http, db, stub }) => {
  stub("slack").on("POST", "/hook").reply(200, "ok");
  expect(await http.post("/api/polls", { title: "Dogs or cats?" })).toHaveStatus(201);
  const list = await http.get("/api/polls");
  expect(list.json).toEqual([{ id: 1, title: "Dogs or cats?" }]);
  await expect(db).toHaveRow("polls", { title: "Dogs or cats?" });
  expect(stub("slack")).toHaveReceived("POST", "/hook", { json: { text: "New poll: Dogs or cats?" } });
});
