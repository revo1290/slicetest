import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { ResolvedOptions } from "../config/config.js";
import { interpolate } from "../environment/app.js";
import { connectionVars, maskPassword } from "./connection.js";
import { startServer } from "./db-server.js";
import { engineFor, type Admin, type Engine } from "./drivers/index.js";
import { applySqlFiles, sqlMigrationFiles } from "./sql-migrations.js";

const exec = promisify(execFile);
const RUN_PREFIX = "slicetest_r";
const TEMPLATE_PREFIX = "slicetest_tpl_";
const STALE_MS = 24 * 60 * 60 * 1000;

/** Start (or reuse) the database server and migrate a template database for the workers to clone. */
export async function startDatabase(opts: ResolvedOptions, ready: Promise<void>) {
  const engine = await engineFor(opts);
  // The config is checked for these; a SLICETEST_DATABASE_URL that turned the project into SQL Server isn't.
  if (engine.name === "mssql" && opts.db.queries) throw new Error("slicetest: db.queries reads the Postgres and MySQL protocols; SQL Server's (TDS) isn't read yet. Remove db.queries, or give this project a db.engine");
  if (engine.name === "mssql" && opts.db.neon) throw new Error("slicetest: db.neon is Neon's protocol for Postgres; it doesn't apply to mssql. Give this project a db.engine");
  let adminUrl: string;
  let stopContainer: (() => Promise<unknown>) | undefined;

  if (opts.db.url) {
    adminUrl = opts.db.url;
  } else {
    const server = await startServer(engine, opts.db);
    adminUrl = server.url;
    if (!opts.db.reuse) stopContainer = server.stop;
  }

  // Unique per run and project, so parallel runs and projects sharing one server never collide.
  // The timestamp lets a later run recognise databases left behind by a run that was killed.
  const prefix = `${RUN_PREFIX}${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
  let admin: Admin | undefined;
  let template: string;
  try {
    admin = await engine.admin(adminUrl).catch((e: Error) => {
      if (!opts.db.url) throw e;
      throw new Error(`slicetest: cannot connect to ${maskPassword(adminUrl)}, the database server in db.url (or SLICETEST_DATABASE_URL): ${reason(e)}`);
    });
    if (!stopContainer) await dropStale(admin);
    const key = opts.db.reuse ? await migrationKey(opts) : undefined;
    template = key ? await cachedTemplate(admin, engine, opts, key) : await freshTemplate(admin, engine, opts, prefix);
    await ready;
  } catch (e) {
    await admin?.close().catch(() => {});
    await stopContainer?.();
    throw e;
  }
  const server = admin;
  return {
    adminUrl,
    template,
    prefix,
    async teardown() {
      try {
        if (!stopContainer) {
          // Shared server: drop only the databases this run created.
          for (const name of await server.databases(`${prefix}_`)) await server.drop(name);
        }
      } finally {
        await server.close();
        await stopContainer?.();
      }
    },
  };
}

async function freshTemplate(admin: Admin, engine: Engine, opts: ResolvedOptions, prefix: string) {
  const template = `${prefix}_template`;
  await admin.create(template);
  await migrate(opts, engine, admin.urlFor(template));
  return template;
}

/**
 * The template for these migrations, built once and kept on the server. The
 * lock makes concurrent runs wait for the first one instead of building their own.
 */
async function cachedTemplate(admin: Admin, engine: Engine, opts: ResolvedOptions, key: string) {
  const name = `${TEMPLATE_PREFIX}${key}`;
  return admin.withLock(name, async () => {
    if ((await admin.databases(name)).includes(name)) return name;
    await admin.create(name);
    try {
      await migrate(opts, engine, admin.urlFor(name));
    } catch (e) {
      // Never leave a half-migrated template behind for later runs to reuse.
      await admin.drop(name).catch(() => {});
      throw e;
    }
    return name;
  });
}

/**
 * A hash of everything that determines the migrated schema, or undefined when
 * that can't be known (a migration command without `inputs`).
 */
export async function migrationKey(opts: Pick<ResolvedOptions, "db" | "root">) {
  const m = opts.db.migrate;
  const hash = createHash("sha256").update(`v1\0${opts.db.image}\0${JSON.stringify(m ?? null)}\0`);
  const inputs = !m ? [] : "atlas" in m ? [atlasDirPath(m.atlas.dir, opts.root)] : "sql" in m ? [path.resolve(opts.root, m.sql)] : m.inputs?.map((p) => path.resolve(opts.root, p));
  if (!inputs) return undefined;
  for (const input of inputs) {
    for (const file of await filesUnder(input)) {
      hash.update(`${path.relative(opts.root, file).replace(/\\/g, "/")}\0`);
      hash.update(await readFile(file));
      hash.update("\0");
    }
  }
  return hash.digest("hex").slice(0, 20);
}

async function filesUnder(target: string): Promise<string[]> {
  const info = await stat(target).catch(() => undefined);
  if (!info) throw new Error(`slicetest: migration input not found: ${target}`);
  if (!info.isDirectory()) return [target];
  const entries = await readdir(target, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    .sort();
}

function atlasDirPath(dir: string, root: string) {
  return path.resolve(root, dir.replace(/^file:\/\//, ""));
}

/** Databases from runs that were killed before cleaning up, recognised by the timestamp in their name. */
async function dropStale(admin: Admin) {
  for (const datname of await admin.databases(RUN_PREFIX)) {
    if (isStaleRunDatabase(datname, Date.now())) await admin.drop(datname).catch(() => {});
  }
}

// The whole name, not the prefix alone: `slicetest_reset_…` or a user's `slicetest_reports` parsed as 1970.
const RUN_DATABASE = new RegExp(`^${RUN_PREFIX}([0-9a-z]+)_[0-9a-f]{6}_(?:template|w\\d+)$`);

export function isStaleRunDatabase(name: string, now: number) {
  const started = RUN_DATABASE.exec(name)?.[1];
  return started !== undefined && now - parseInt(started, 36) > STALE_MS;
}

async function migrate(opts: ResolvedOptions, engine: Engine, url: string) {
  const m = opts.db.migrate;
  if (!m) return;
  const output = await applyMigrations(opts, engine, url, m);
  // Some tools exit 0 when they couldn't connect (drizzle-kit push through a driver that can't reach
  // the server): an empty database after migrating means they did nothing.
  const driver = await engine.driver(url);
  try {
    if ((await driver.listTables(opts.db.schemas, [])).length > 0) return;
  } finally {
    await driver.close();
  }
  const tail = output.trim().split("\n").slice(-15).join("\n");
  throw new Error(
    `slicetest: db.migrate finished without error but created no tables${engine.name === "sqlite" ? "" : ` in ${opts.db.schemas.join(", ")}`}. Check that it reaches the database at DATABASE_URL.${tail ? `\nIts output:\n${tail}` : ""}`,
  );
}

async function applyMigrations(opts: ResolvedOptions, engine: Engine, url: string, m: NonNullable<ResolvedOptions["db"]["migrate"]>): Promise<string> {
  if ("atlas" in m) {
    const dir = atlasDirUrl(m.atlas.dir, opts.root);
    return run("atlas", ["migrate", "apply", "--url", engine.atlasUrl(url), "--dir", dir], opts.root);
  } else if ("sql" in m) {
    const files = await sqlMigrationFiles(path.resolve(opts.root, m.sql));
    const driver = await engine.driver(url);
    try {
      await applySqlFiles(files, (sql) => driver.exec(sql), opts.root);
    } finally {
      await driver.close();
    }
    return "";
  }
  // Through the platform shell (sh or cmd.exe), like app.command, with the same {{db.*}} placeholders.
  const vars: Record<string, string> = { "db.url": url };
  if (engine.name === "sqlite") vars["db.path"] = (await import("../database/drivers/sqlite.js")).sqlitePath(url);
  Object.assign(vars, connectionVars(engine.name, url, vars["db.path"]));
  const env = Object.fromEntries(Object.entries(m.env ?? {}).map(([k, v]) => [k, interpolate(v, vars, `db.migrate.env.${k}`)]));
  return run(interpolate(m.command, vars, "db.migrate.command"), [], opts.root, { DATABASE_URL: url, ...env }, true);
}

/**
 * Atlas wants `file://<path>` with forward slashes. Absolute paths (including
 * Windows drive paths) are made relative to the root, which is the cwd Atlas runs in.
 */
export function atlasDirUrl(dir: string, root: string) {
  if (dir.startsWith("file://")) return dir;
  const rel = path.isAbsolute(dir) || /^[a-zA-Z]:[\\/]/.test(dir) ? path.relative(root, dir) : dir;
  return `file://${rel.replace(/\\/g, "/")}`;
}

async function run(cmd: string, args: string[], cwd: string, env: Record<string, string> = {}, shell = false) {
  try {
    const { stdout, stderr } = await exec(cmd, args, { cwd, env: { ...process.env, ...env }, shell, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    return `${stdout}${stderr}`;
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message: string };
    throw new Error(`slicetest: migration failed: ${cmd} ${args.join(" ")}\n${err.stderr || err.stdout || err.message}`);
  }
}

/** An AggregateError (a host that resolves to several addresses) has no message of its own. */
function reason(e: Error) {
  const inner = (e as Error & { errors?: Error[] }).errors;
  return e.message || inner?.map((i) => i.message).filter(Boolean).join("; ") || String(e);
}
