import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import type { ContainerOptions, DbOptions } from "../../config/config.js";

const COMPOSE_FILES = ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml", "podman-compose.yml", "podman-compose.yaml"];

/** Development mail servers; `mail: true` does their job in-process. */
const MAIL_CATCHERS = /(^|\/)(mailpit|mailhog|maildev|smtp4dev|greenmail[\w-]*|mailcatcher|inbucket)(:|$)/;

/** Known images: the port they listen on, how to empty them, and the variable apps usually read. */
const KNOWN: { match: RegExp; port: number; reset?: string[]; env?: (name: string) => [string, string] }[] = [
  { match: /(^|\/)(redis|redis-stack|keydb)(:|$)/, port: 6379, reset: ["redis-cli", "FLUSHALL"], env: (n) => ["REDIS_URL", `redis://{{container.${n}}}`] },
  { match: /(^|\/)valkey(:|$)/, port: 6379, reset: ["valkey-cli", "FLUSHALL"], env: (n) => ["REDIS_URL", `redis://{{container.${n}}}`] },
  { match: /(^|\/)memcached(:|$)/, port: 11211 },
  {
    match: /(^|\/)mongo(:|$)/,
    port: 27017,
    reset: ["mongosh", "--quiet", "--eval", "db.getMongo().getDBNames().filter((n) => !['admin', 'config', 'local'].includes(n)).forEach((n) => db.getSiblingDB(n).dropDatabase())"],
    env: (n) => ["MONGODB_URL", `mongodb://{{container.${n}}}`],
  },
  { match: /(^|\/)(elasticsearch|opensearch)(:|$)/, port: 9200, env: (n) => ["ELASTICSEARCH_URL", `http://{{container.${n}}}`] },
  { match: /(^|\/)minio(:|$)/, port: 9000, env: (n) => ["S3_ENDPOINT", `http://{{container.${n}}}`] },
  { match: /(^|\/)rabbitmq(:|$)/, port: 5672, env: (n) => ["AMQP_URL", `amqp://guest:guest@{{container.${n}}}`] },
];

/**
 * Reads docker compose: a postgres / mysql / SQL Server service sets the database engine
 * and image; Redis, Mongo, MinIO and other images become `containers`.
 */
export async function fromCompose(root: string, notes: string[], dirs: string[] = [""]) {
  const db: DbOptions = {};
  const containers: Record<string, ContainerOptions> = {};
  const appEnv: Record<string, string> = {};
  let mail = false;
  const file = dirs.flatMap((d) => COMPOSE_FILES.map((f) => path.join(d, f))).find((f) => existsSync(path.join(root, f)));
  if (!file) return { db, containers, appEnv, mail };
  let doc: { services?: Record<string, Record<string, any>> };
  try {
    doc = (parse(await readFile(path.join(root, file), "utf8")) ?? {}) as typeof doc;
  } catch (e) {
    notes.push(`${file}: couldn't parse it (${(e as Error).message}); skipped`);
    return { db, containers, appEnv, mail };
  }
  for (const [name, svc] of Object.entries(doc.services ?? {})) {
    const image = typeof svc?.image === "string" ? svc.image : undefined;
    // A service built from source (with or without an image name for the result, like Laravel Sail's) is usually the app.
    if (!image || svc?.build) {
      if (svc?.build) notes.push(`${file}: service "${name}" is built from source; if it's the app, app.command replaces it`);
      continue;
    }
    if (/(^|\/)(postgres|postgis)(:|$)/.test(image) || /(^|\/)postgis\//.test(image)) {
      db.image = image;
      notes.push(`db: Postgres image ${image} (${file} service "${name}")`);
      continue;
    }
    if (/(^|\/)(mysql|mariadb)(:|$)/.test(image)) {
      db.engine = "mysql";
      db.image = image;
      notes.push(`db: MySQL image ${image} (${file} service "${name}"). Install mysql2 and @testcontainers/mysql next to slicetest.`);
      continue;
    }
    if (/(^|\/)mssql\/server(:|$)/.test(image)) {
      db.engine = "mssql";
      db.image = image;
      // The license is the user's to accept: only a compose file that already accepts it carries over.
      const accepted = /^y(es)?$/i.test(envOf(svc.environment).ACCEPT_EULA ?? "");
      if (accepted) db.acceptEula = true;
      notes.push(`db: SQL Server image ${image} (${file} service "${name}"). ${mssqlNote(accepted ? `${file} accepts its license (ACCEPT_EULA=Y), so db.acceptEula: true` : undefined)}`);
      continue;
    }
    if (MAIL_CATCHERS.test(image)) {
      mail = true;
      Object.assign(appEnv, { SMTP_HOST: "{{mail.host}}", SMTP_PORT: "{{mail.port}}" });
      notes.push(`mail: ${image} (${file} service "${name}") is replaced by slicetest's own SMTP server, passed to the app as SMTP_HOST / SMTP_PORT. Rename them to what your app reads`);
      continue;
    }
    const known = KNOWN.find((k) => k.match.test(image));
    const port = known?.port ?? containerPort(svc.ports?.[0] ?? svc.expose?.[0]);
    if (!port) {
      notes.push(`${file}: service "${name}" (${image}) exposes no port; skipped`);
      continue;
    }
    const environment = envOf(svc.environment);
    const command = Array.isArray(svc.command) ? svc.command.map(String) : typeof svc.command === "string" ? svc.command.split(/\s+/).filter(Boolean) : undefined;
    containers[name] = {
      image,
      port,
      ...(Object.keys(environment).length ? { env: environment } : {}),
      ...(command?.length ? { command } : {}),
      ...(known?.reset ? { reset: known.reset } : {}),
    };
    const [key, value] = known?.env?.(name) ?? [];
    if (key && value) appEnv[key] = value;
    notes.push(
      `containers.${name}: ${image} (${file})${key ? `, passed to the app as ${key}` : `, at {{container.${name}}}`}${known?.reset ? "" : ". Add `reset` to empty it between scenarios"}`,
    );
  }
  return { db, containers, appEnv, mail };
}

/** `"6379:6379"`, `"127.0.0.1:5432:5432/tcp"`, `9000`, `{ target: 6379 }` → the port inside the container. */
export function containerPort(spec: unknown): number | undefined {
  if (spec && typeof spec === "object" && "target" in spec) return Number((spec as { target: unknown }).target) || undefined;
  if (typeof spec !== "string" && typeof spec !== "number") return undefined;
  const last = String(spec).split("/")[0]!.split(":").at(-1)!;
  const n = Number(last.split("-")[0]);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function envOf(environment: unknown): Record<string, string> {
  if (Array.isArray(environment)) {
    return Object.fromEntries(environment.map(String).filter((e) => e.includes("=")).map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]));
  }
  if (environment && typeof environment === "object") return Object.fromEntries(Object.entries(environment).map(([k, v]) => [k, String(v ?? "")]));
  return {};
}

/** What a SQL Server project needs next to slicetest, and whose license it is. */
export function mssqlNote(accepted?: string) {
  return `Install mssql and @testcontainers/mssqlserver next to slicetest (npm i -D mssql @testcontainers/mssqlserver). ${accepted ?? "The container starts only once you add db.acceptEula: true, which accepts Microsoft's SQL Server license (https://go.microsoft.com/fwlink/?linkid=857698): read it first"}`;
}
