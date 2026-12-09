import type { ResolvedOptions } from "../config/config.js";
import { configureContainerRuntime, loadContainers } from "../environment/container-runtime.js";
import type { Engine } from "./drivers/driver.js";
import { findPostgres, imageMajor, lookedIn, startLocalPostgres, type PostgresInstall } from "./drivers/local-postgres.js";

export type DbServer = ResolvedOptions["db"]["server"];

/** Things that touch the machine, replaceable in tests. */
export interface ServerProbes {
  /** Throws when there is no container runtime to start a database in. */
  containerRuntime(): Promise<unknown>;
  findLocal(preferMajor?: number): Promise<PostgresInstall | undefined>;
  /** Where `findLocal` looks, for messages. */
  looked(): string[];
}

export const machineProbes: ServerProbes = {
  async containerRuntime() {
    configureContainerRuntime();
    const { getContainerRuntimeClient } = await loadContainers(() => import("testcontainers"));
    await getContainerRuntimeClient();
  },
  findLocal: (major) => findPostgres(major),
  looked: () => lookedIn(),
};

export type ServerChoice = { kind: "container" } | { kind: "local"; install: PostgresInstall; fallback?: string };

/**
 * How to get a database server when no URL is given. `auto` keeps containers wherever a runtime answers, so
 * nothing changes there, and falls back to an installed PostgreSQL only when none does.
 */
export async function chooseServer(server: DbServer, engine: string, image: string, probes: ServerProbes = machineProbes): Promise<ServerChoice> {
  if (engine !== "postgres" || server === "container") return { kind: "container" };
  const looked = () => lookedText(probes.looked());
  if (server === "local") {
    const install = await probes.findLocal(imageMajor(image));
    if (!install) throw new Error(`slicetest: db.server is "local", but no PostgreSQL is installed (${looked()}). Install PostgreSQL, put its bin directory on PATH, or set db.server to auto or container`);
    return { kind: "local", install };
  }
  let why: string;
  try {
    await probes.containerRuntime();
    return { kind: "container" };
  } catch (e) {
    why = (e as Error).message.split("\n")[0]!.replace(/^slicetest: /, "");
  }
  const install = await probes.findLocal(imageMajor(image));
  if (install) return { kind: "local", install, fallback: why };
  throw new Error(`slicetest: no way to start a database server: ${noServer(why, probes.looked())}`);
}

export function lookedText(places: string[]) {
  return `looked on ${places.join(", ").replace(/^PATH, /, "PATH, in ")}`;
}

/** Why no server can be started, and every way to get one. */
export function noServer(why: string, looked: string[]) {
  return `no container runtime (${why}), and no PostgreSQL installed (${lookedText(looked)}). Start Docker or a Podman machine (\`podman machine start\`), install PostgreSQL, or set SLICETEST_DATABASE_URL / db.url to an existing database server`;
}

/** Starts the server for a run: a container, or the installed PostgreSQL. */
export async function startServer(engine: Engine, db: ResolvedOptions["db"], probes: ServerProbes = machineProbes): Promise<{ url: string; stop(): Promise<unknown> }> {
  const choice = engine.local ? ({ kind: "container" } as const) : await chooseServer(db.server, engine.name, db.image, probes);
  if (choice.kind === "local") {
    if (choice.fallback) {
      process.stderr.write(`slicetest: no container runtime (${choice.fallback}); starting PostgreSQL ${choice.install.version} from ${choice.install.bin}. Set db.server: local to always use it.\n`);
    }
    return startLocalPostgres(choice.install, db.reuse);
  }
  if (!engine.local) configureContainerRuntime();
  return engine.startContainer(db.image, db.reuse, { acceptEula: db.acceptEula });
}
