import path from "node:path";
import { defineConfig } from "vitest/config";
import { slicetest } from "../../../src/vitest.js";

export default defineConfig({
  root: import.meta.dirname,
  resolve: { alias: [{ find: /^slicetest$/, replacement: path.resolve(import.meta.dirname, "../../../src/index.ts") }] },
  plugins: [
    slicetest({
      app: { command: "node app.mjs", ready: { log: "app ready" }, env: { PORT: "{{app.port}}", DB_CONNECTION: "{{db.adoNet}}" } },
      // This repository's own CI accepts the license for the container it starts.
      db: { engine: "mssql", acceptEula: true, migrate: { sql: "schema.sql" }, seed: "seed.sql", keep: ["categories"] },
    }),
  ],
  test: { name: "mssql", include: ["*.scenario.ts", "*.scenario.yaml"] },
});
