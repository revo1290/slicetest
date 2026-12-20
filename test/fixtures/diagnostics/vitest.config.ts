import path from "node:path";
import { defineConfig } from "vitest/config";
import { slicetest } from "../../../src/vitest.js";

export default defineConfig({
  root: import.meta.dirname,
  resolve: { alias: [{ find: /^slicetest$/, replacement: path.resolve(import.meta.dirname, "../../../src/index.ts") }] },
  plugins: [
    slicetest({
      app: {
        command: "node app.mjs",
        env: { PORT: "{{app.port}}", DATABASE_URL: "{{db.url}}", PAY_URL: "{{stub.pay}}", SIDECAR_URL: "{{service.sidecar}}" },
        ready: { log: "fixture ready" },
      },
      db: { migrate: { sql: "schema.sql" }, queries: true },
      stubs: ["pay", { name: "geo", hosts: ["api.geo.test"] }],
      services: { sidecar: { command: "node sidecar.mjs", ready: { log: "sidecar up" } } },
    }),
  ],
  test: { include: ["*.scenario.ts"], sequence: { concurrent: false } },
});
