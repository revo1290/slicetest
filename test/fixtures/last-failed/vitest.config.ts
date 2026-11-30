import { defineConfig } from "vitest/config";
import { slicetest } from "../../../src/vitest.js";

export default defineConfig({
  root: import.meta.dirname,
  plugins: [slicetest({ app: { command: "node app.mjs", ready: { log: "ready" } }, db: false })],
  test: { name: "last-failed", include: ["*.scenario.yaml"] },
});
