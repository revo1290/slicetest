import { defineConfig } from "vitest/config";
import { slicetest } from "../../../src/vitest.js";

// A migration that doesn't run: the run fails with the migration's error, not as a crash of slicetest.
export default defineConfig({
  root: import.meta.dirname,
  plugins: [slicetest({ app: { command: "node app.mjs", env: { PORT: "{{app.port}}" }, ready: { log: "app ready" } }, db: { migrate: { sql: "bad.sql" } } })],
  test: { include: ["*.scenario.yaml"] },
});
