import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", include: ["test/unit/**/*.test.ts"], testTimeout: 30_000 } },
      { test: { name: "integration", include: ["test/integration/**/*.test.ts"], testTimeout: 30_000 } },
      { test: { name: "repository", include: ["test/repository/**/*.test.ts"], testTimeout: 30_000 } },
      "examples/vitest.node.config.ts",
      "examples/vitest.python.config.ts",
      "test/fixtures/services/vitest.config.ts",
      "test/fixtures/mysql/vitest.config.ts",
      "test/fixtures/mssql/vitest.config.ts",
      "test/fixtures/containers/vitest.config.ts",
      "test/fixtures/mail/vitest.config.ts",
      "test/fixtures/race/vitest.config.ts",
      "test/fixtures/sqlite/vitest.config.ts",
      "test/fixtures/auth/vitest.config.ts",
      "test/fixtures/webhooks/vitest.config.ts",
      "test/fixtures/intercept/vitest.config.ts",
      "test/fixtures/shared-app/vitest.config.ts",
      "test/fixtures/no-db/vitest.config.ts",
      "test/fixtures/neon/vitest.config.ts",
      "test/fixtures/graphql/vitest.config.ts",
      // grpcio from the examples' Python venv: the app side of gRPC is a real implementation, not this repo's client.
      "test/fixtures/grpc/vitest.config.ts",
      "test/fixtures/migrate-env/vitest.config.ts",
      "test/fixtures/data-seed/vitest.config.ts",
      "test/fixtures/startup-rows/vitest.config.ts",
      "test/fixtures/bad-input/vitest.config.ts",
      "test/fixtures/bad-migration/vitest.config.ts",
    ],
  },
});
