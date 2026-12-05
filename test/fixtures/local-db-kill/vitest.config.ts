import path from "node:path";
import { defineConfig } from "vitest/config";
import { slicetest } from "../../../src/vitest.js";

// Not a project of the root config: test/integration/local-postgres.test.ts runs it and checks what is left afterwards.
export default defineConfig({
  root: import.meta.dirname,
  resolve: { alias: [{ find: /^slicetest$/, replacement: path.resolve(import.meta.dirname, "../../../src/index.ts") }] },
  plugins: [slicetest({ app: { command: "node app.mjs", ready: { log: "ready" } }, workers: 1, db: { server: "local", reuse: false, migrate: { sql: "schema.sql" } } })],
  test: { name: "local-db-kill", include: ["*.scenario.ts"] },
});
