import path from "node:path";
import { defineConfig } from "vitest/config";
import { slicetest } from "../../../src/vitest.js";

export default defineConfig({
  root: import.meta.dirname,
  resolve: { alias: [{ find: /^slicetest$/, replacement: path.resolve(import.meta.dirname, "../../../src/index.ts") }] },
  plugins: [
    slicetest({
      // gRPC on the app's own port: ready waits for an HTTP/2 handshake there.
      app: { command: "node app.mjs", env: { PORT: "{{app.port}}", BILLING_ADDR: "{{stub.billing}}" } },
      db: false,
      stubs: [{ name: "billing", grpc: { proto: "../grpc/protos/billing/v1/billing.proto", include: ["../grpc/protos"] } }],
      grpc: { proto: "../grpc/protos/orders/v1/orders.proto", minCoverage: 75 },
    }),
  ],
  test: { include: ["*.scenario.ts", "*.scenario.yaml"] },
});
