// A container that exits before it is ready: the error says why, from the container's own log.
// The macOS and Windows jobs have no Linux containers: skipped there, as the other container tests are.
import { expect, test } from "vitest";
import { startWithLogs } from "../../src/environment/container-runtime.js";

const noContainers = process.platform !== "linux" || process.env.SLICETEST_DB_SERVER === "local";

test.skipIf(noContainers)("a container that exits during start-up carries its log in the error", { timeout: 120_000 }, async () => {
  const { GenericContainer, Wait } = await import("testcontainers");
  const definition = new GenericContainer("postgres:19-alpine")
    .withEntrypoint(["sh", "-c"])
    // Both on stderr: Docker sends stdout and stderr apart, so their order relative to each other isn't kept.
    .withCommand(["echo 'starting' >&2; echo 'This program requires a machine with at least 2000 megabytes of memory' >&2; exit 1"])
    .withWaitStrategy(Wait.forLogMessage("never printed"));
  const error = await startWithLogs(definition, "the test container (postgres:19-alpine)").catch((e: Error) => e);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toMatch(/^slicetest: the test container \(postgres:19-alpine\) didn't start: /);
  expect((error as Error).message).toMatch(/Its log:\n {2}starting\n {2}This program requires a machine with at least 2000 megabytes of memory$/);
});

test.skipIf(noContainers)("a long log keeps its first lines too, where a server says why it crashed before its dump tool fills the end", { timeout: 120_000 }, async () => {
  const { GenericContainer, Wait } = await import("testcontainers");
  const definition = new GenericContainer("postgres:19-alpine")
    .withEntrypoint(["sh", "-c"])
    .withCommand(["echo 'fatal error: Resource temporarily unavailable' >&2; for i in $(seq 1 100); do echo \"dump $i\" >&2; done; exit 1"])
    .withWaitStrategy(Wait.forLogMessage("never printed"));
  const error = (await startWithLogs(definition, "the test container").catch((e: Error) => e)) as Error & { logs: string[] };
  expect(error.message).toMatch(/Its log:\n {2}fatal error: Resource temporarily unavailable\n {2}dump 1\n/);
  expect(error.message).toMatch(/ {2}dump 39\n {2}…\n {2}dump 81\n/);
  expect(error.message).toMatch(/ {2}dump 100$/);
  expect(error.logs[0]).toBe("fatal error: Resource temporarily unavailable");
});
