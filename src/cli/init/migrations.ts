import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { MigrateOptions } from "../../config/config.js";
import { PHOENIX_SECRET } from "./app.js";
import type { Project } from "./project.js";

/** Where plain SQL migrations usually live (golang-migrate, goose, sqlx, Diesel, dbmate). */
const SQL_MIGRATION_DIRS = ["migrations", "db/migrations", "sql/migrations", "database/migrations"];

/** `.sql` files, or Diesel's directories with an `up.sql`. */
function hasSqlMigrations(dir: string) {
  if (!existsSync(dir)) return false;
  return readdirSync(dir, { withFileTypes: true }).some((e) => (e.isFile() && e.name.endsWith(".sql")) || (e.isDirectory() && existsSync(path.join(dir, e.name, "up.sql"))));
}

/**
 * The Atlas migrations directory, relative to the project root: from an atlas.hcl's
 * `dir = "file://..."` (in the root, the app's directory or atlas/, db/), else a
 * migrations/ folder with an atlas.sum.
 */
async function findAtlas(root: string, appDir: string) {
  for (const dir of [...new Set(["", appDir, "atlas", "db", "database"])]) {
    const hcl = path.join(root, dir, "atlas.hcl");
    if (!existsSync(hcl)) continue;
    const found = /\bdir\s*=\s*"file:\/\/([^"]+)"/.exec(await readFile(hcl, "utf8"))?.[1];
    const rel = path.posix.join(dir.replace(/\\/g, "/"), (found ?? "migrations").replace(/^\.\//, ""));
    if (existsSync(path.join(root, rel))) return rel;
  }
  for (const dir of [...new Set(["migrations", path.posix.join(appDir, "migrations")])]) {
    if (existsSync(path.join(root, dir, "atlas.sum"))) return dir;
  }
  return undefined;
}

/** The migration tool the project uses, with the command or directory that applies its migrations. */
export async function detectMigrations(p: Project, notes: string[]): Promise<MigrateOptions | undefined> {
  const { root, appDir, appRoot, has, read, deps, gemfile, phoenix, dotnet, nuget, laravel, symfony, php } = p;
  let migrate: MigrateOptions | undefined;
  const migrationsDir = SQL_MIGRATION_DIRS.find((d) => hasSqlMigrations(path.join(appRoot, d)));
  const atlas = await findAtlas(root, appDir);
  if (atlas) {
    migrate = { atlas: { dir: `file://${atlas}` } };
    notes.push(`db: Atlas migrations in ${atlas}/`);
  } else if (phoenix && has("priv/repo/migrations")) {
    migrate = { command: "mix ecto.migrate", inputs: ["priv/repo/migrations"], env: { MIX_ENV: "prod", SECRET_KEY_BASE: PHOENIX_SECRET } };
    notes.push("db: Ecto migrations (mix ecto.migrate, in MIX_ENV=prod like the app)");
  } else if (dotnet && nuget.has("microsoft.entityframeworkcore.design") && has(path.posix.join(path.posix.dirname(dotnet.file), "Migrations"))) {
    const migrations = path.posix.join(path.posix.dirname(dotnet.file), "Migrations");
    migrate = { command: `dotnet ef database update --project ${dotnet.file}`, inputs: [migrations] };
    notes.push(`db: EF Core migrations in ${migrations}/ (dotnet ef database update; install it with \`dotnet tool install --global dotnet-ef\`)`);
  } else if (laravel) {
    migrate = { command: "php artisan migrate --force", inputs: ["database/migrations"] };
    notes.push("db: Laravel migrations (php artisan migrate), given the same DB_* variables as the app");
  } else if (symfony && php["doctrine/doctrine-migrations-bundle"]) {
    migrate = { command: "php bin/console doctrine:migrations:migrate --no-interaction", inputs: ["migrations"] };
    notes.push("db: Doctrine migrations (doctrine:migrations:migrate)");
  } else if (has("prisma/schema.prisma")) {
    migrate = { command: "npx prisma migrate deploy", inputs: ["prisma/migrations"] };
    notes.push("db: Prisma (prisma migrate deploy)");
  } else if (has("alembic.ini")) {
    const location = /^\s*script_location\s*=\s*(\S+)/m.exec(await read("alembic.ini"))?.[1] ?? "alembic";
    migrate = { command: "alembic upgrade head", inputs: [path.posix.join(location.replace("%(here)s/", ""), "versions")] };
    notes.push("db: Alembic (alembic upgrade head)");
  } else if (has("manage.py")) {
    migrate = { command: "python manage.py migrate" };
    notes.push("db: Django migrations. Add `inputs` (your apps' migrations dirs) to cache them between runs.");
  } else if (/\brails\b/.test(gemfile) && has("db/migrate")) {
    migrate = { command: "bin/rails db:migrate", inputs: ["db/migrate"] };
    notes.push("db: Rails migrations");
  } else if (deps["drizzle-kit"]) {
    // drizzle-kit migrate/push connect with whatever driver the project has (with only Neon's,
    // over a WebSocket that a local server doesn't answer); the generated SQL needs no driver.
    const configFile = ["drizzle.config.ts", "drizzle.config.js", "drizzle.config.mjs", "drizzle.config.json"].find(has);
    const out = (configFile && /\bout\s*:\s*["'`]([^"'`]+)["'`]/.exec(await read(configFile))?.[1]?.replace(/^\.\//, "")) || "drizzle";
    migrate = { sql: out };
    notes.push(
      has(out)
        ? `db: Drizzle migrations in ${out}/, applied as SQL in name order`
        : `db: Drizzle, migrations expected in ${out}/ (drizzle.config's out), which doesn't exist yet: run \`npx drizzle-kit generate\` and commit them`,
    );
  } else if (deps.knex) {
    migrate = { command: "npx knex migrate:latest", inputs: ["migrations"] };
    notes.push("db: Knex migrations");
  } else if (migrationsDir) {
    migrate = { sql: migrationsDir };
    notes.push(`db: SQL migrations in ${migrationsDir}/, applied in version order (down migrations left out)`);
  } else if (has("schema.sql")) {
    migrate = { sql: "schema.sql" };
    notes.push("db: schema.sql");
  } else {
    notes.push("db: no migrations found; the database starts empty. Set db.migrate.");
  }

  // Migrations found in the app's directory: their paths are relative to it, and commands run there.
  if (appDir && migrate && !("atlas" in migrate)) {
    if ("sql" in migrate) migrate = { sql: path.posix.join(appDir, migrate.sql) };
    else migrate = { ...migrate, command: `cd ${appDir} && ${migrate.command}`, ...(migrate.inputs ? { inputs: migrate.inputs.map((i) => path.posix.join(appDir, i)) } : {}) };
  }
  return migrate;
}
