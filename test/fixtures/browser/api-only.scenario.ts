import { expect } from "vitest";
import { scenario } from "slicetest/browser";

scenario("without browser.url the page opens the app", async ({ page }) => {
  const res = await page.goto("/");
  expect(await res?.json()).toEqual({ service: "api" });
});
