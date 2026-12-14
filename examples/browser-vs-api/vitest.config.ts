import path from "node:path";
import { defineConfig } from "vitest/config";
import { slicetest } from "../../src/vitest.js";

// measure.mjs runs this with MEASURE_FILES=api or browser. SQLite: no container, so the numbers don't include one.
export default defineConfig({
  root: import.meta.dirname,
  resolve: {
    alias: [
      { find: /^slicetest\/browser$/, replacement: path.resolve(import.meta.dirname, "../../src/browser.ts") },
      { find: /^slicetest$/, replacement: path.resolve(import.meta.dirname, "../../src/index.ts") },
    ],
  },
  plugins: [
    slicetest({
      app: { command: "node api.mjs", env: { PORT: "{{app.port}}", DATABASE_PATH: "{{db.path}}", SLACK_URL: "{{stub.slack}}" }, ready: { log: "api ready" } },
      services: { web: { command: "node web.mjs", env: { PORT: "{{service.web.port}}", API_URL: "{{app.url}}" }, ready: { log: "web ready" } } },
      browser: { url: "{{service.web}}" },
      db: { engine: "sqlite", migrate: { sql: "schema.sql" } },
      stubs: ["slack"],
      workers: 1,
    }),
  ],
  test: { name: "browser-vs-api", include: [`${process.env.MEASURE_FILES ?? "*"}.scenario.ts`], testTimeout: 15_000 },
});
