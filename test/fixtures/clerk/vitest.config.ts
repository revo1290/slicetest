import { defineConfig } from "vitest/config";
import { slicetest } from "../../../src/vitest.js";

export default defineConfig({
  root: import.meta.dirname,
  plugins: [
    slicetest({
      app: { command: "node app.mjs", env: { PORT: "{{app.port}}", CLERK_API: "{{stub.clerk}}" }, ready: { log: "app ready" } },
      db: false,
      auth: true,
      stubs: [{ name: "clerk", hosts: ["api.clerk.com"] }],
    }),
  ],
  test: { name: "clerk", include: ["*.scenario.yaml"] },
});
