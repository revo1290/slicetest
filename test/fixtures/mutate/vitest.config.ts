import path from "node:path";
import { defineConfig } from "vitest/config";
import { slicetest } from "../../../src/vitest.js";

export default defineConfig({
  root: import.meta.dirname,
  resolve: { alias: [{ find: /^slicetest$/, replacement: path.resolve(import.meta.dirname, "../../../src/index.ts") }] },
  plugins: [
    slicetest({
      app: { command: "node app.mjs", env: { PORT: "{{app.port}}", DB_PATH: "{{db.path}}", PAY_URL: "{{stub.pay}}" }, ready: { log: "fixture ready" } },
      db: { engine: "sqlite", migrate: { sql: "schema.sql" } },
      stubs: ["pay"],
    }),
  ],
  test: { include: [process.env.MUTATE_FILES ?? "*.scenario.{ts,yaml}"] },
});
