import path from "node:path";
import { defineConfig } from "vitest/config";
import { slicetest } from "../../../src/vitest.js";

// Run by test/integration/corporate-network.test.ts, which starts the company proxy and writes its CA.
export default defineConfig({
  root: import.meta.dirname,
  resolve: { alias: [{ find: /^slicetest$/, replacement: path.resolve(import.meta.dirname, "../../../src/index.ts") }] },
  plugins: [
    slicetest({
      app: { command: "node app.mjs", env: { PORT: "{{app.port}}", RECORDED_URL: "{{stub.recorded}}" }, ready: { log: "app ready" } },
      db: false,
      stubs: [
        { name: "weather", hosts: ["api.weather.test"] },
        { name: "recorded", upstream: "https://api.recorded.test/v1", recordings: process.env.RECORDINGS_FILE },
      ],
      network: { proxy: process.env.CORP_PROXY || undefined, ca: [process.env.CORP_CA ?? "missing.pem"] },
    }),
  ],
  test: { name: "corporate", include: ["*.scenario.ts"] },
});
