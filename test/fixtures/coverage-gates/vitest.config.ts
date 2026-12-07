import path from "node:path";
import { defineConfig } from "vitest/config";
import { slicetest } from "../../../src/vitest.js";

const minCoverage = Number(process.env.COVERAGE_MINIMUM ?? 100);
const source = process.env.COVERAGE_SOURCE;
const openapi = source === "fromApp" ? { fromApp: "/openapi.yaml" } : { spec: "openapi.yaml" };

export default defineConfig({
  root: import.meta.dirname,
  resolve: { alias: [{ find: /^slicetest$/, replacement: path.resolve(import.meta.dirname, "../../../src/index.ts") }] },
  plugins: [
    slicetest({
      app: { command: "node app.mjs", ready: { log: "ready" } },
      db: false,
      ...(source === "grpc"
        ? { grpc: { proto: process.env.COVERAGE_PROTO ?? "../grpc/protos/orders/v1/orders.proto", minCoverage } }
        : { openapi: { ...openapi, minCoverage } }),
    }),
  ],
  test: { include: ["*.scenario.ts"] },
});
