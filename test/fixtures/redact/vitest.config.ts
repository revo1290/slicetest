import { defineConfig } from "vitest/config";
import { loadConfigFile, slicetest } from "../../../src/vitest.js";

// Expected to fail: its output must not hold a single secret (test/integration/redact-output.test.ts).
export default defineConfig({
  root: import.meta.dirname,
  plugins: [slicetest(loadConfigFile(import.meta.dirname, "slicetest.config.yaml"))],
  test: { include: ["*.scenario.ts", "*.scenario.yaml"] },
});
