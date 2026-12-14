import { expect } from "vitest";
import { scenario } from "slicetest/browser";

scenario("without browser.url the page opens the app", async ({ page }) => {
  const res = await page.goto("/");
  expect(await res?.json()).toEqual({ service: "api" });
});

scenario("the browser disconnects", async ({ page }) => {
  await page.context().browser()!.close();
});

scenario("a disconnected browser is replaced for the next scenario", async ({ page }) => {
  expect((await page.goto("/"))?.ok()).toBe(true);
});
