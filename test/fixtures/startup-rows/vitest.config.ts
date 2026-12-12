import { defineConfig } from "vitest/config";
import { slicetest } from "../../../src/vitest.js";

export default defineConfig({
  root: import.meta.dirname,
  plugins: [
    slicetest({
      app: { command: "node app.mjs", env: { PORT: "{{app.port}}", DATABASE_URL: "{{db.url}}" }, ready: { log: "app ready" } },
      db: { migrate: { sql: "schema.sql" } },
    }),
  ],
  test: { name: "startup-rows", include: ["*.scenario.yaml"] },
});
