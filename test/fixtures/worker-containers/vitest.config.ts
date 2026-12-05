import path from "node:path";
import { defineConfig } from "vitest/config";
import { slicetest } from "../../../src/vitest.js";

// Not a project of the root config: test/integration/worker-scope.test.ts runs it and checks what is left afterwards.
export default defineConfig({
  root: import.meta.dirname,
  resolve: { alias: [{ find: /^slicetest$/, replacement: path.resolve(import.meta.dirname, "../../../src/index.ts") }] },
  plugins: [
    slicetest({
      app: { command: "node app.mjs", ready: { log: "ready" }, scope: "worker" },
      containers: { cache: { image: "redis:8-alpine", port: 6379 } },
      workers: 1,
      db: false,
    }),
  ],
  test: { name: "worker-containers", include: ["*.scenario.ts"] },
});
