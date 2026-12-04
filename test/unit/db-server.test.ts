import { expect, test } from "vitest";
import { chooseServer, type ServerProbes } from "../../src/database/db-server.js";

const pg16 = { bin: "/usr/lib/postgresql/16/bin", version: "16.15", major: 16 };
const noRuntime = async () => {
  throw new Error("Could not find a working container runtime strategy");
};
const probes = (p: Partial<ServerProbes>): ServerProbes => ({ containerRuntime: async () => {}, findLocal: async () => pg16, looked: () => ["PATH", "/usr/lib/postgresql/*/bin"], ...p });

test("auto keeps using a container wherever there is a runtime", async () => {
  let looked = false;
  const choice = await chooseServer("auto", "postgres", "postgres:19-alpine", probes({ findLocal: async () => ((looked = true), pg16) }));
  expect(choice).toEqual({ kind: "container" });
  expect(looked).toBe(false);
});

test("auto falls back to the local PostgreSQL when there is no container runtime, preferring the image's version", async () => {
  let preferred: number | undefined;
  const choice = await chooseServer("auto", "postgres", "postgres:19-alpine", probes({ containerRuntime: noRuntime, findLocal: async (m) => ((preferred = m), pg16) }));
  expect(choice).toEqual({ kind: "local", install: pg16, fallback: "Could not find a working container runtime strategy" });
  expect(preferred).toBe(19);
});

test("with neither, the error lists every way to get a database", async () => {
  const error = await chooseServer("auto", "postgres", "postgres:19-alpine", probes({ containerRuntime: noRuntime, findLocal: async () => undefined })).catch((e: Error) => e.message);
  expect(error).toContain("no container runtime (Could not find a working container runtime strategy)");
  expect(error).toContain("no PostgreSQL installed (looked on PATH, in /usr/lib/postgresql/*/bin)");
  expect(error).toContain("Start Docker or a Podman machine");
  expect(error).toContain("install PostgreSQL");
  expect(error).toContain("SLICETEST_DATABASE_URL / db.url");
});

test("MySQL has no local server: without a runtime, the container error stays", async () => {
  expect(await chooseServer("auto", "mysql", "mysql:9.7", probes({ containerRuntime: noRuntime }))).toEqual({ kind: "container" });
});

test("container and local skip the other one", async () => {
  expect(await chooseServer("container", "postgres", "postgres:19-alpine", probes({ containerRuntime: noRuntime }))).toEqual({ kind: "container" });
  let probed = false;
  expect(await chooseServer("local", "postgres", "postgres:16", probes({ containerRuntime: async () => void (probed = true) }))).toEqual({ kind: "local", install: pg16 });
  expect(probed).toBe(false);
  const error = await chooseServer("local", "postgres", "postgres:16", probes({ findLocal: async () => undefined })).catch((e: Error) => e.message);
  expect(error).toMatch(/db\.server is "local", but no PostgreSQL is installed \(looked on PATH, in \/usr\/lib\/postgresql\/\*\/bin\)/);
});
