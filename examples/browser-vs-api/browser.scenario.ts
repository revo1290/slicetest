import { expect } from "vitest";
import { scenario } from "slicetest/browser";

const runs = Array.from({ length: Number(process.env.MEASURE_SCENARIOS ?? 10) }, (_, i) => i + 1);

scenario.each(runs)("creating a poll stores it and notifies Slack, in the page (%i)", async (_, { page, db, stub }) => {
  stub("slack").on("POST", "/hook").reply(200, "ok");
  await page.goto("/");
  await page.getByText("0 polls").waitFor();
  await page.getByLabel("Title").fill("Dogs or cats?");
  await page.getByRole("button", { name: "Create" }).click();
  await page.getByRole("listitem").filter({ hasText: "Dogs or cats?" }).waitFor();
  await expect(db).toHaveRow("polls", { title: "Dogs or cats?" });
  expect(stub("slack")).toHaveReceived("POST", "/hook", { json: { text: "New poll: Dogs or cats?" } });
});
