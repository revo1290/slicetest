import path from "node:path";
import { mssqlNote } from "./compose.js";
import type { Draft } from "./draft.js";
import { ODBC_DRIVER, djangoDbEnv, djangoSettingsModule, pythonUsesSqlite, sqlalchemyDriver } from "./python.js";
import type { Project } from "./project.js";
import { prismaDatasourceEnv } from "../prisma.js";

/** Where the project says it uses SQLite, and the URL form its framework reads. */
async function detectSqlite({ appRoot: root, read, deps, python, gemfile, django }: Project) {
  if (/provider\s*=\s*"sqlite"/.test(await read("prisma/schema.prisma"))) return { why: "Prisma provider", url: "file:{{db.path}}" };
  if (/adapter:\s*sqlite3/.test(await read("config/database.yml"))) return { why: "config/database.yml", url: "sqlite3:{{db.path}}" };
  if (/\bgem ['"]sqlite3['"]/.test(gemfile) && !/\bgem ['"](pg|mysql2)['"]/.test(gemfile)) return { why: "sqlite3 gem", url: "sqlite3:{{db.path}}" };
  const isDjango = !!django;
  if (django && /django\.db\.backends\.sqlite3/.test(django.text)) return { why: "Django settings", url: "{{db.url}}" };
  const pgOrMysql = deps.pg || deps.postgres || deps.mysql2 || /\b(psycopg|asyncpg|pymysql|mysqlclient)/.test(python);
  if (pgOrMysql) return undefined;
  if (deps["better-sqlite3"] || deps.sqlite3 || deps["@libsql/client"]) return { why: "a SQLite driver is a dependency", url: "{{db.url}}" };
  if (!isDjango && python.trim() && (await pythonUsesSqlite(root))) return { why: "sqlite3 or a SQLite URL in the Python code; the app must take its file from DATABASE_URL", url: "{{db.url}}" };
  return undefined;
}

/** SQLite, when the project says it uses it and compose names no other database. */
export async function pickSqlite(p: Project, d: Draft) {
  const { env } = d.app;
  const composeDb = d.db;
  const { notes } = d;
  const sqlite = await detectSqlite(p);
  if (sqlite && !composeDb.engine) {
    composeDb.engine = "sqlite";
    env.DATABASE_URL = sqlite.url;
    notes.push(p.django?.pinned ? `db: SQLite (${sqlite.why}), no container needed` : `db: SQLite (${sqlite.why}), no container needed. The app gets DATABASE_URL=${sqlite.url}; {{db.path}} is the plain file path`);
  }
}

/** The engine and the variables that carry the test database, for the frameworks that name their own. */
export function tuneDatabase(p: Project, d: Draft) {
  const { appDir, has, deps, python, mix, dotnet, nuget, laravel, django, gemfile } = p;
  const { env, dotnetConnection } = d.app;
  const { notes, files, mail } = d;
  const composeDb = d.db;
  const exampleText = p.envExample?.text ?? "";
  let migrate = d.migrate;
  const mysqlDeps = !!deps.mysql2 || !!deps.mysql || /\b(pymysql|mysqlclient|aiomysql)\b/.test(python) || /\bgem ['"]mysql2['"]/.test(gemfile) || /:myxql\b/.test(mix);
  if (!composeDb.engine && mysqlDeps) {
    composeDb.engine = "mysql";
    notes.push("db: MySQL (a MySQL driver is a dependency). Install mysql2 and @testcontainers/mysql next to slicetest.");
  }
  if (!composeDb.engine && /\bmssql-jdbc\b/.test(d.app.jvmBuild ?? "")) {
    composeDb.engine = "mssql";
    notes.push(`db: SQL Server (mssql-jdbc is a dependency). ${mssqlNote()}`);
  }
  if (!composeDb.engine && (/\b(pymssql|mssql-django|django-mssql-backend|django-pyodbc-azure)\b/.test(python) || /["']ENGINE["']\s*:\s*["'](mssql|sql_server\.pyodbc)["']/.test(django?.text ?? ""))) {
    composeDb.engine = "mssql";
    notes.push(`db: SQL Server (a SQL Server driver or backend is a Python dependency). ${mssqlNote()}`);
  }
  if (django && !django.pinned && composeDb.engine === "mssql" && env.DATABASE_URL === "{{db.url}}") {
    // dj-database-url reads mssqlms:// as mssql-django (mssql:// is the older django-pyodbc-azure) and the query as OPTIONS.
    const scheme = /\bdjango-pyodbc-azure\b/.test(python) ? "mssql" : "mssqlms";
    env.DATABASE_URL = `${scheme}://{{db.user}}:{{db.password}}@{{db.host}}:{{db.port}}/{{db.name}}?driver=${ODBC_DRIVER.replace(/ /g, "+")}&extra_params=TrustServerCertificate%3Dyes`;
    if (migrate && "command" in migrate) migrate = { ...migrate, env: { ...migrate.env, DATABASE_URL: env.DATABASE_URL } };
    notes.push(`db: Django reads DATABASE_URL in dj-database-url's ${scheme}:// form, through ${ODBC_DRIVER} (install it, and pyodbc)`);
  }
  if (django?.pinned) {
    if (!composeDb.engine && /django\.db\.backends\.mysql/.test(django.text)) composeDb.engine = "mysql";
    const engine = composeDb.engine ?? "postgres";
    const dbEnv = djangoDbEnv(engine);
    delete env.DATABASE_URL;
    Object.assign(env, dbEnv);
    if (migrate && "command" in migrate) migrate = { ...migrate, env: { ...migrate.env, ...dbEnv } };
    files[path.posix.join(appDir, "slicetest_settings.py")] = djangoSettingsModule(django.file, engine, django.text);
    notes.push("db: your Django settings name their own database, so slicetest_settings.py imports them and uses the test database instead (DJANGO_SETTINGS_MODULE). `migrate` never touches your database. Delete the file once your settings read DATABASE_URL");
  }
  // SQLAlchemy reads the driver from the URL, and postgresql:// (or mysql://) means one the project may not have.
  const driver = !has("manage.py") && /\b(sqlalchemy|sqlmodel)\b/.test(python) ? sqlalchemyDriver(composeDb.engine ?? "postgres", python) : undefined;
  if (driver && env.DATABASE_URL === "{{db.url}}") {
    const odbc = driver.endsWith("odbc") ? `?driver=${ODBC_DRIVER.replace(/ /g, "+")}&TrustServerCertificate=yes` : "";
    const url = `${driver}://{{db.user}}:{{db.password}}@{{db.host}}:{{db.port}}/{{db.name}}${odbc}`;
    env.DATABASE_URL = url;
    if (migrate && "command" in migrate) migrate = { ...migrate, env: { ...migrate.env, DATABASE_URL: url } };
    notes.push(`db: SQLAlchemy with the ${driver.split("+")[1]} driver, named in DATABASE_URL${odbc ? ` with ${ODBC_DRIVER} (install it)` : ""}`);
  }
  if (dotnet) {
    if (!composeDb.engine && [...nuget].some((n) => /^(pomelo\.entityframeworkcore\.mysql|mysqlconnector|mysql\.data|mysql\.entityframeworkcore)$/.test(n))) {
      composeDb.engine = "mysql";
      notes.push("db: MySQL (a MySQL provider is a NuGet dependency). Install mysql2 and @testcontainers/mysql next to slicetest.");
    } else if (!composeDb.engine && nuget.has("microsoft.entityframeworkcore.sqlserver")) {
      composeDb.engine = "mssql";
      notes.push(`db: SQL Server (Microsoft.EntityFrameworkCore.SqlServer). ${mssqlNote()}`);
    } else if (!composeDb.engine && nuget.has("microsoft.entityframeworkcore.sqlite") && ![...nuget].some((n) => n.startsWith("npgsql"))) {
      composeDb.engine = "sqlite";
      notes.push("db: SQLite (Microsoft.EntityFrameworkCore.Sqlite), no container needed");
    }
    // ASP.NET reads ConnectionStrings:<name> from ConnectionStrings__<name>; `dotnet ef` builds the same host, so it reads it too.
    const dbEnv = { [`ConnectionStrings__${dotnetConnection}`]: "{{db.adoNet}}" };
    Object.assign(env, dbEnv);
    if (migrate && "command" in migrate) migrate = { ...migrate, env: dbEnv };
    notes.push(`db: ConnectionStrings__${dotnetConnection} is the test database as an ADO.NET connection string ({{db.adoNet}})`);
  }
  if (laravel) {
    // Laravel names its connection in .env (DB_CONNECTION=sqlite is the default of new projects).
    const connection = /^\s*DB_CONNECTION\s*=\s*["']?(\w+)/m.exec(exampleText)?.[1];
    if (!composeDb.engine && connection === "sqlite") {
      composeDb.engine = "sqlite";
      notes.push("db: SQLite (DB_CONNECTION=sqlite in .env.example), no container needed");
    } else if (!composeDb.engine && (connection === "mysql" || connection === "mariadb")) {
      composeDb.engine = "mysql";
      notes.push(`db: MySQL (DB_CONNECTION=${connection} in .env.example). Install mysql2 and @testcontainers/mysql next to slicetest.`);
    } else if (!composeDb.engine && connection === "sqlsrv") {
      composeDb.engine = "mssql";
      notes.push(`db: SQL Server (DB_CONNECTION=sqlsrv in .env.example). ${mssqlNote()}`);
    }
    const connectionName = composeDb.engine === "mysql" ? "mysql" : composeDb.engine === "mssql" ? "sqlsrv" : "pgsql";
    const dbEnv: Record<string, string> =
      composeDb.engine === "sqlite"
        ? { DB_CONNECTION: "sqlite", DB_DATABASE: "{{db.path}}" }
        : { DB_CONNECTION: connectionName, DB_HOST: "{{db.host}}", DB_PORT: "{{db.port}}", DB_DATABASE: "{{db.name}}", DB_USERNAME: "{{db.user}}", DB_PASSWORD: "{{db.password}}" };
    if (composeDb.engine === "mssql") {
      dbEnv.DB_TRUST_SERVER_CERTIFICATE = "true";
      notes.push("db: Laravel's sqlsrv connection needs PHP's pdo_sqlsrv extension, and the container's certificate is its own: uncomment trust_server_certificate in config/database.php so it reads DB_TRUST_SERVER_CERTIFICATE");
    }
    if (env.DATABASE_URL?.startsWith("{{")) delete env.DATABASE_URL;
    Object.assign(env, dbEnv);
    if (migrate && "command" in migrate) migrate = { ...migrate, env: dbEnv };
    if (mail) {
      delete env.SMTP_HOST;
      delete env.SMTP_PORT;
      Object.assign(env, { MAIL_MAILER: "smtp", MAIL_HOST: "{{mail.host}}", MAIL_PORT: "{{mail.port}}" });
      notes.push("mail: Laravel's MAIL_MAILER=smtp, MAIL_HOST and MAIL_PORT point at slicetest's SMTP server");
    }
  }
  d.migrate = migrate;
}

/** The variables a Prisma datasource reads (`url`, `directUrl`, `shadowDatabaseUrl`) besides DATABASE_URL, which the app and `migrate` already get. */
export async function prismaEnv(p: Project, d: Draft) {
  if (!p.has("prisma/schema.prisma") || !d.migrate || !("command" in d.migrate)) return;
  const names = [...new Set(prismaDatasourceEnv(await p.read("prisma/schema.prisma")).map((v) => v.name))].filter((n) => n !== "DATABASE_URL");
  if (!names.length) return;
  // The same URL the app gets for DATABASE_URL: SQLite's file URL, or the test database's.
  const url = d.app.env.DATABASE_URL ?? "{{db.url}}";
  for (const name of names) d.app.env[name] ??= url;
  d.migrate = { ...d.migrate, env: { ...d.migrate.env, ...Object.fromEntries(names.map((n) => [n, url])) } };
  d.notes.push(`db: Prisma's schema reads ${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]}, so the app and prisma migrate get the test database in ${names.length > 1 ? "each" : "it"}`);
}

/** The OpenAPI file next to the app, whose responses every scenario is checked against. */
export function detectOpenapi(p: Project, d: Draft) {
  const { has } = p;
  const { notes } = d;
  const openapi = ["openapi.yaml", "openapi.yml", "openapi.json", "docs/openapi.yaml", "docs/openapi.yml", "docs/openapi.json"].find(has);
  if (openapi) notes.push(`openapi: ${openapi}. Every response will be checked against it.`);
  d.openapi = openapi;
}

/** Neon's driver, or no database at all when nothing in the project wants one. */
export function finishDatabase(p: Project, d: Draft) {
  const { deps, python, gemfile, mix, php, nuget, pkg, composer, dotnet, has } = p;
  const { env, jvmBuild } = d.app;
  const { notes, migrate } = d;
  const composeDb = d.db;
  const neon = !!(deps["@neondatabase/serverless"] || deps["@vercel/postgres"]);
  if (neon) notes.push("db: Neon's serverless driver (db.neon): DATABASE_URL is a Neon-style URL whose HTTP queries slicetest answers from the test database");

  // An app with no migrations, no database in compose and no database library gets no database at all.
  const dbLibrary =
    Object.keys(deps).some((d) => /^(pg|postgres|mysql2?|@prisma\/client|prisma|drizzle-orm|knex|typeorm|sequelize|kysely|better-sqlite3|sqlite3|@neondatabase\/serverless|@vercel\/postgres|@libsql\/client|mongoose|mongodb)$/.test(d)) ||
    /data-jpa|data-jdbc|spring-jdbc|r2dbc|postgresql|mysql|mssql-jdbc|flyway|liquibase|hibernate/.test(jvmBuild ?? "") ||
    /\b(psycopg|sqlalchemy|asyncpg|pymysql|mysqlclient|django|peewee|tortoise|sqlmodel)\b/.test(python) ||
    /\b(rails|activerecord|sequel|pg|mysql2|sqlite3)\b/.test(gemfile) ||
    Object.keys(php).some((d) => /^(laravel\/framework|illuminate\/database|doctrine\/(orm|dbal)|doctrine\/doctrine-bundle)$/.test(d)) ||
    [...nuget].some((n) => /^(microsoft\.entityframeworkcore|npgsql|dapper|mysqlconnector|pomelo\.|microsoft\.data\.(sqlite|sqlclient))/.test(n)) ||
    /:(ecto_sql|postgrex|myxql|ecto_sqlite3)\b/.test(mix);
  const knownStack = !!pkg || jvmBuild !== undefined || python.trim().length > 0 || gemfile.length > 0 || !!composer || !!dotnet || !!mix;
  const noDb = knownStack && !dbLibrary && !migrate && !composeDb.engine && !composeDb.image && !has("manage.py");
  if (noDb) {
    // Whatever was meant to reach the database (DATABASE_URL, SPRING_DATASOURCE_*, ConnectionStrings__*).
    for (const [k, v] of Object.entries(env)) if (v.includes("{{db.")) delete env[k];
    for (let i = notes.findIndex((n) => n.startsWith("db: ConnectionStrings__")); i >= 0; i = notes.findIndex((n) => n.startsWith("db: ConnectionStrings__"))) notes.splice(i, 1);
    const i = notes.indexOf("db: no migrations found; the database starts empty. Set db.migrate.");
    if (i >= 0) notes.splice(i, 1);
    notes.push("db: none (no migrations, no database in compose, no database library), so `db: false`: no container is started");
  }
  d.neon = neon;
  d.noDb = noDb;
}
