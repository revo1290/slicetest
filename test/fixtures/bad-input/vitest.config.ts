import { defineConfig } from "vitest/config";
import { slicetest } from "../../../src/vitest.js";

// Mistakes a user makes in a scenario file: what the run prints should name the file and line, not slicetest's own frames.
export default defineConfig({
  root: import.meta.dirname,
  plugins: [slicetest({ app: { command: "node app.mjs", env: { PORT: "{{app.port}}" }, ready: { log: "app ready" } }, db: false })],
  test: { include: ["*.scenario.yaml"] },
});
