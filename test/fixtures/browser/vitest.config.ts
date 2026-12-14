import path from "node:path";
import { defineConfig } from "vitest/config";
import { slicetest } from "../../../src/vitest.js";

// Env, not several configs: test/integration/browser.test.ts runs this project with and without a frontend, and with a restarting app.
const frontend = process.env.BROWSER_FRONTEND !== "none";
const files = (process.env.BROWSER_FILES ?? "polls").split(",");

export default defineConfig({
  root: import.meta.dirname,
  resolve: {
    alias: [
      { find: /^slicetest\/browser$/, replacement: path.resolve(import.meta.dirname, "../../../src/browser.ts") },
      { find: /^slicetest$/, replacement: path.resolve(import.meta.dirname, "../../../src/index.ts") },
    ],
  },
  plugins: [
    slicetest({
      app: {
        command: "node api.mjs",
        env: { PORT: "{{app.port}}", DATABASE_PATH: "{{db.path}}", SLACK_URL: "{{stub.slack}}" },
        ready: { log: "api ready" },
        ...(process.env.BROWSER_RESTART ? { restart: "scenario" as const } : {}),
      },
      ...(frontend
        ? {
            services: { web: { command: "node web.mjs", env: { PORT: "{{service.web.port}}", API_URL: "{{app.url}}" }, ready: { log: "web ready" } } },
            browser: { url: "{{service.web}}", ...(process.env.BROWSER_SCREENSHOTS ? { screenshots: process.env.BROWSER_SCREENSHOTS === "false" ? false : process.env.BROWSER_SCREENSHOTS } : {}) },
          }
        : {}),
      db: { engine: "sqlite", migrate: { sql: "schema.sql" } },
      stubs: ["slack"],
      workers: 1,
    }),
  ],
  test: { name: "browser", include: files.map((f) => `${f}.scenario.ts`), testTimeout: 15_000 },
});
