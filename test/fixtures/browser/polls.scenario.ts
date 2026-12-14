import { expect } from "vitest";
import { scenario } from "slicetest/browser";

scenario("a poll created in the page is stored and announced", async ({ page, db, stub }) => {
  stub("slack").on("POST", "/hook").reply(200, "ok");
  await page.goto("/");
  await page.getByText("0 polls").waitFor();
  await page.getByLabel("Title").fill("Dogs or cats?");
  await page.getByRole("button", { name: "Create" }).click();
  await page.getByRole("listitem").filter({ hasText: "Dogs or cats?" }).waitFor();
  await expect(db).toHaveRow("polls", { title: "Dogs or cats?" });
  expect(stub("slack")).toHaveReceived("POST", "/hook", { json: { text: "New poll: Dogs or cats?" } });
});

scenario("the next scenario starts with an empty database and a fresh browser", async ({ page, db }) => {
  await page.goto("/");
  await page.getByText("0 polls").waitFor();
  expect(await page.locator("#visits").textContent()).toBe("stored: null");
  expect(await page.context().cookies()).toEqual([]);
  expect(await db.count("polls")).toBe(0);
});

scenario("the page, through the frontend, shows what the http client wrote to the app", async ({ page, http, stub }) => {
  stub("slack").on("POST", "/hook").reply(200, "ok");
  expect(await http.post("/api/polls", { title: "Made over HTTP" })).toHaveStatus(201);
  await page.goto("/");
  await page.getByRole("listitem").filter({ hasText: "Made over HTTP" }).waitFor();
  expect(new URL(page.url()).origin).not.toBe(new URL(http.baseUrl).origin);
});
