import path from "node:path";
import { defineConfig } from "vitest/config";
import { slicetest } from "../../../src/vitest.js";

const python = process.platform === "win32" ? "..\\..\\..\\examples\\python-api\\.venv\\Scripts\\python.exe" : "../../../examples/python-api/.venv/bin/python";

export default defineConfig({
  root: import.meta.dirname,
  resolve: { alias: [{ find: /^slicetest$/, replacement: path.resolve(import.meta.dirname, "../../../src/index.ts") }] },
  plugins: [
    slicetest({
      app: {
        command: `${python} app.py`,
        env: { PORT: "{{app.port}}", GRPC_PORT: "{{app.grpcPort}}", DB_PATH: "{{db.path}}", BILLING_ADDR: "{{stub.billing}}" },
        ready: { log: "app ready" },
      },
      db: { engine: "sqlite", migrate: { sql: "schema.sql" } },
      stubs: [
        { name: "billing", grpc: { proto: "protos/billing/v1/billing.proto", include: ["protos"] } },
        // Reached over TLS by host name: the app's grpcio trusts slicetest's CA through GRPC_DEFAULT_SSL_ROOTS_FILE_PATH.
        { name: "ledger", grpc: { proto: "protos/ledger/v1/ledger.proto" }, hosts: ["ledger.internal"] },
      ],
      grpc: { proto: "protos/orders/v1/orders.proto", separatePort: true, minCoverage: 100 },
      strictStubs: true,
    }),
  ],
  test: { name: "grpc", include: ["*.scenario.ts", "*.scenario.yaml"] },
});
