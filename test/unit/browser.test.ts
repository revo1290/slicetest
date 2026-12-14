import { expect, test } from "vitest";
import { loadPlaywright } from "../../src/browser/browser.js";

test("a scenario asking for a page without Playwright installed is told what to install", async () => {
  const missing = Object.assign(new Error("Cannot find package 'playwright'"), { code: "ERR_MODULE_NOT_FOUND" });
  await expect(loadPlaywright(() => Promise.reject(missing))).rejects.toThrow("slicetest: page needs Playwright, an optional peer dependency: npm i -D playwright, then npx playwright install chromium");
});

test("any other error loading Playwright is passed on as it is", async () => {
  await expect(loadPlaywright(() => Promise.reject(new Error("broken install")))).rejects.toThrow("broken install");
});
