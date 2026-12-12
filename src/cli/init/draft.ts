import type { CliConfig, ContainerOptions, DbOptions, MigrateOptions } from "../../config/config.js";
import type { AppPlan } from "./app.js";

/** The config as `detect` builds it: each step reads the project and adds what it found, with a note saying why. */
export interface Draft {
  /** One line per guess, e.g. "app: package.json has a start script". */
  notes: string[];
  /** Fixed advice for every project: not something found in this one, so it is listed apart from the notes. */
  tips: string[];
  app: AppPlan;
  migrate?: MigrateOptions;
  db: DbOptions;
  containers: Record<string, ContainerOptions>;
  mail: boolean;
  auth: boolean;
  authClerk: boolean;
  stubs: NonNullable<CliConfig["stubs"]>;
  /** Files the config needs, by path relative to the project. */
  files: Record<string, string>;
  openapi?: string;
  neon: boolean;
  noDb: boolean;
}

export function toConfig(appDir: string, d: Draft): CliConfig {
  const { command, build, env, readyPath, readyTimeout, scope, workers } = d.app;
  const { db: composeDb, containers, mail, auth, authClerk, stubs, openapi, neon, noDb, migrate } = d;
  return {
    app: { ...(appDir ? { cwd: appDir } : {}), command, ...(build ? { build } : {}), env, ready: { path: readyPath }, ...(readyTimeout ? { readyTimeout } : {}), ...(scope ? { scope } : {}) },
    ...(workers ? { workers } : {}),
    ...(noDb ? { db: false as const } : migrate || neon || Object.keys(composeDb).length ? { db: { ...composeDb, ...(neon ? { neon: true } : {}), ...(migrate ? { migrate } : {}) } } : {}),
    ...(Object.keys(containers).length ? { containers } : {}),
    ...(mail ? { mail: true } : {}),
    ...(auth || authClerk ? { auth: true } : {}),
    stubs,
    ...(openapi ? { openapi } : {}),
  };
}
