import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

export const ODBC_DRIVER = "ODBC Driver 18 for SQL Server";

export function djangoDbEnv(engine: string): Record<string, string> {
  const base = { DJANGO_SETTINGS_MODULE: "slicetest_settings" };
  if (engine === "sqlite") return { ...base, SLICETEST_DB_NAME: "{{db.path}}" };
  return { ...base, SLICETEST_DB_NAME: "{{db.name}}", SLICETEST_DB_USER: "{{db.user}}", SLICETEST_DB_PASSWORD: "{{db.password}}", SLICETEST_DB_HOST: "{{db.host}}", SLICETEST_DB_PORT: "{{db.port}}" };
}

/** The project's settings with the test database. Their ENGINE is kept when it fits (PostGIS, SpatiaLite). */
export function djangoSettingsModule(settingsFile: string, engine: string, settings: string) {
  const module = settingsFile.replace(/(\/__init__)?\.py$/, "").replace(/\//g, ".");
  const own = /["']ENGINE["']\s*:\s*["']([\w.]+)["']/.exec(settings)?.[1];
  const family = engine === "sqlite" ? /sqlite|spatialite/ : engine === "mysql" ? /mysql/ : engine === "mssql" ? /mssql|sql_server/ : /postgres|postgis|psycopg/;
  const fallback = engine === "mssql" ? "mssql" : `django.db.backends.${engine === "sqlite" ? "sqlite3" : engine === "mysql" ? "mysql" : "postgresql"}`;
  const backend = own && family.test(own) ? own : fallback;
  const fields = engine === "sqlite" ? ["NAME"] : ["NAME", "USER", "PASSWORD", "HOST", "PORT"];
  return [
    "# Written by `npx slicetest init`: your settings, with the database slicetest makes for each run,",
    "# so tests and their migrations never reach the database your settings name. Delete this file",
    "# (and the variables that mention it in slicetest.config.yaml) once your settings read DATABASE_URL.",
    "import os",
    "",
    `from ${module} import *  # noqa: F403`,
    "",
    "DATABASES = {",
    '    "default": {',
    `        "ENGINE": "${backend}",`,
    ...fields.map((f) => `        "${f}": os.environ["SLICETEST_DB_${f}"],`),
    // mssql-django connects through ODBC, and the container's certificate is its own.
    ...(engine === "mssql" ? [`        "OPTIONS": {"driver": "${ODBC_DRIVER}", "extra_params": "TrustServerCertificate=yes"},`] : []),
    "    }",
    "}",
    "",
  ].join("\n");
}

/** The `dialect+driver` a SQLAlchemy URL needs, when the driver isn't the dialect's default (psycopg2, mysqlclient). */
export function sqlalchemyDriver(engine: string, python: string) {
  if (engine === "postgres") {
    if (/\bpsycopg2/.test(python)) return undefined;
    if (/\bpsycopg\b/.test(python)) return "postgresql+psycopg";
    if (/\basyncpg\b/.test(python)) return "postgresql+asyncpg";
  } else if (engine === "mssql") {
    // The mssql dialect's default is pyodbc, but its URL has to name the ODBC driver.
    if (/\bpymssql\b/.test(python)) return "mssql+pymssql";
    if (/\baioodbc\b/.test(python)) return "mssql+aioodbc";
    return "mssql+pyodbc";
  } else if (engine === "mysql") {
    if (/\bmysqlclient\b/.test(python)) return undefined;
    if (/\bpymysql\b/.test(python)) return "mysql+pymysql";
    if (/\baiomysql\b/.test(python)) return "mysql+aiomysql";
  }
  return undefined;
}

const SQLITE_IN_PYTHON = /^\s*(import|from)\s+sqlite3\b|["']sqlite(\+\w+)?:\/\/\//m;
const NOT_APP_CODE = new Set(["node_modules", "__pycache__", "venv", "env", "migrations", "tests", "test", "alembic", "scenarios"]);

/** `import sqlite3` or a SQLite URL in the Python files at the root or one directory down. */
export async function pythonUsesSqlite(root: string) {
  const inDir = async (dir: string, depth: number): Promise<boolean> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.endsWith(".py") && SQLITE_IN_PYTHON.test(await readFile(full, "utf8").catch(() => ""))) return true;
      if (depth > 0 && entry.isDirectory() && !entry.name.startsWith(".") && !NOT_APP_CODE.has(entry.name) && (await inDir(full, depth - 1))) return true;
    }
    return false;
  };
  return inDir(root, 1);
}
