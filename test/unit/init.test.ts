import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { parse } from "yaml";
import { resolveOptions } from "../../src/config/config.js";
import { detect, init } from "../../src/cli/init.js";
import { pythonAppModule } from "../../src/cli/init/python.js";
import { repoRoot } from "../support/paths.js";

async function project(files: Record<string, string>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "slicetest-init-"));
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  return root;
}

test.each([
  [
    "Node + Prisma + OpenAPI",
    { "package.json": JSON.stringify({ scripts: { start: "node server.js" } }), "prisma/schema.prisma": "", "openapi.yaml": "openapi: 3.1.0" },
    { app: { command: "npm start" }, db: { migrate: { command: "npx prisma migrate deploy", inputs: ["prisma/migrations"] } }, openapi: "openapi.yaml" },
  ],
  [
    "Next.js (build before start)",
    { "package.json": JSON.stringify({ scripts: { build: "next build", start: "next start" }, dependencies: { next: "16.0.0" } }) },
    { app: { command: "npm start", build: "npm run build" } },
  ],
  [
    "FastAPI + Alembic",
    { "requirements.txt": "fastapi\nuvicorn\n", "alembic.ini": "[alembic]\nscript_location = db/alembic\n" },
    { app: { command: "uvicorn main:app --port {{app.port}}" }, db: { migrate: { command: "alembic upgrade head", inputs: ["db/alembic/versions"] } } },
  ],
  [
    "Rails",
    { Gemfile: "gem 'rails'\n", "db/migrate/001_init.rb": "" },
    { app: { command: "bin/rails server -p {{app.port}} -P tmp/pids/slicetest-{{app.port}}.pid" }, db: { migrate: { command: "bin/rails db:migrate", inputs: ["db/migrate"] } } },
  ],
  [
    "Go + Atlas",
    { "go.mod": "module x", "migrations/atlas.sum": "", "migrations/1.sql": "" },
    { app: { command: "go run ." }, db: { migrate: { atlas: { dir: "file://migrations" } } } },
  ],
  ["plain SQL migrations", { "go.mod": "module x", "migrations/001.sql": "" }, { db: { migrate: { sql: "migrations" } } }],
  [
    "Go with the server in cmd/ and golang-migrate in db/migrations",
    { "go.mod": "module example.com/shop\n", "cmd/worker/main.go": "package main\n", "cmd/shop/main.go": "package main\n", "internal/x.go": "package x\n", "db/migrations/1_a.up.sql": "", "db/migrations/1_a.down.sql": "" },
    { app: { command: "go run ./cmd/shop", build: "go build ./...", readyTimeout: 60_000 }, db: { migrate: { sql: "db/migrations" } } },
  ],
  ["Go with main.go at the root", { "go.mod": "module x", "main.go": "// x\npackage main\n", "cmd/tool/main.go": "package main\n" }, { app: { command: "go run ." } }],
  [
    "Rust + Diesel",
    { "Cargo.toml": "[package]\nname = \"api\"\n", "migrations/2024-01-01-000000_users/up.sql": "" },
    { app: { command: "cargo run -q", build: "cargo build -q", readyTimeout: 120_000 }, db: { migrate: { sql: "migrations" } } },
  ],
])("detects %s", async (_, files, expected) => {
  const { config } = await detect(await project(files));
  expect(config).toMatchObject(expected);
});

test("an unknown project gets a placeholder command and explanations", async () => {
  const { config, notes, tips } = await detect(await project({}));
  expect(config.app.command).toContain("TODO");
  expect(config.db).toBeUndefined();
  expect(notes).toEqual(["app: couldn't tell how to start the app. Set app.command.", "db: no migrations found; the database starts empty. Set db.migrate."]);
  // Fixed advice, not something found in the project: kept apart so it isn't read as a detection.
  expect(tips).toEqual(["calls to URLs written in the code (such as https://api.github.com) can be stubbed: name the host in a stub's `hosts`. With the top-level key `offline: true`, the first run names every host the app calls"]);
});

test("@vercel/blob becomes a stub on vercel.com, with the placeholder token the SDK parses a store id from", async () => {
  const root = await project({
    "package.json": JSON.stringify({ scripts: { start: "next start" }, dependencies: { next: "16", "@vercel/blob": "2" } }),
    ".env.example": "BLOB_READ_WRITE_TOKEN=\n",
  });

  const { config, notes } = await detect(root);

  expect(config.stubs).toContainEqual({ name: "blob", hosts: ["vercel.com"] });
  expect(config.app.env).toMatchObject({ BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_slicetest_slicetest" });
  expect(notes).toContain("stubs.blob: @vercel/blob calls vercel.com; the stub answers there (register its routes in scenarios)");
});

test("init writes a config with the detections as comments, and refuses to overwrite", async () => {
  const root = await project({ "package.json": JSON.stringify({ scripts: { start: "node ." } }), "schema.sql": "" });

  const { files } = await init(root);

  expect(files).toEqual(["slicetest.config.yaml", path.join("scenarios", "smoke.scenario.yaml")]);
  const text = await readFile(path.join(root, "slicetest.config.yaml"), "utf8");
  // slicetest isn't installed in this project: the schema of this version, by URL.
  const { version } = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
  expect(text.split("\n")[0]).toBe(`# yaml-language-server: $schema=https://unpkg.com/slicetest@${version}/schema/config.schema.json`);
  expect(text).toContain("# - db: schema.sql");
  expect(parse(text)).toMatchObject({ app: { command: "npm start", env: { PORT: "{{app.port}}" } }, db: { migrate: { sql: "schema.sql" } } });
  // The fixed advice sits under its own heading, below what was found.
  expect(text).toMatch(/# - db: schema\.sql[^\n]*\n(# - [^\n]*\n)*#\n# Tips:\n# - calls to URLs written in the code \(such as https:\/\/api\.github\.com\)/);
  await expect(init(root)).rejects.toThrow("already exists. Use --force to overwrite.");
  await expect(init(root, { force: true })).resolves.toBeDefined();
});

test("with slicetest installed, the config and the scenario reference its schema by a relative path, which works offline", async () => {
  const root = await project({ "package.json": JSON.stringify({ scripts: { start: "node ." } }), "node_modules/slicetest/schema/config.schema.json": "{}", "node_modules/slicetest/schema/scenario.schema.json": "{}" });

  await init(root);

  expect((await readFile(path.join(root, "slicetest.config.yaml"), "utf8")).split("\n")[0]).toBe("# yaml-language-server: $schema=./node_modules/slicetest/schema/config.schema.json");
  expect((await readFile(path.join(root, "scenarios", "smoke.scenario.yaml"), "utf8")).split("\n")[0]).toBe("# yaml-language-server: $schema=../node_modules/slicetest/schema/scenario.schema.json");
});

test("reads docker compose: the database image, and other services as containers with a reset", async () => {
  const compose = `
services:
  app:
    build: .
  db:
    image: postgis/postgis:17-3.5
    ports: ["5432:5432"]
  cache:
    image: valkey/valkey:8
  search:
    image: docker.elastic.co/elasticsearch/elasticsearch:8.15.0
    environment:
      - discovery.type=single-node
      - xpack.security.enabled=false
  storage:
    image: minio/minio
    command: server /data
    environment: { MINIO_ROOT_USER: test }
  mail:
    image: axllent/mailpit
    ports: ["127.0.0.1:8025:8025/tcp", "1025:1025"]
  worker-only:
    image: busybox
`;
  const { config, notes } = await detect(await project({ "package.json": JSON.stringify({ scripts: { start: "node ." } }), "compose.yaml": compose }));
  expect(config.db).toEqual({ image: "postgis/postgis:17-3.5" });
  expect(notes.join("\n")).toContain("worker-only");
  expect(config.containers).toEqual({
    cache: { image: "valkey/valkey:8", port: 6379, reset: ["valkey-cli", "FLUSHALL"] },
    search: { image: "docker.elastic.co/elasticsearch/elasticsearch:8.15.0", port: 9200, env: { "discovery.type": "single-node", "xpack.security.enabled": "false" } },
    storage: { image: "minio/minio", port: 9000, command: ["server", "/data"], env: { MINIO_ROOT_USER: "test" } },
  });
  expect(config.mail).toBe(true);
  // What init writes is a valid config.
  expect(() => resolveOptions(config, "/")).not.toThrow();
  expect(config.app.env).toMatchObject({ REDIS_URL: "redis://{{container.cache}}", ELASTICSEARCH_URL: "http://{{container.search}}", S3_ENDPOINT: "http://{{container.storage}}" });
  expect(notes).toEqual(
    expect.arrayContaining([
      'compose.yaml: service "app" is built from source; if it\'s the app, app.command replaces it',
      'compose.yaml: service "worker-only" (busybox) exposes no port; skipped',
    ]),
  );
});

test("a MySQL service or driver switches the engine", async () => {
  const fromCompose = await detect(await project({ "docker-compose.yml": "services:\n  db:\n    image: mysql:8.4\n" }));
  expect(fromCompose.config.db).toEqual({ engine: "mysql", image: "mysql:8.4" });
  const fromDeps = await detect(await project({ "package.json": JSON.stringify({ scripts: { start: "node ." }, dependencies: { mysql2: "^3" } }) }));
  expect(fromDeps.config.db).toEqual({ engine: "mysql" });
});

test("a mail catcher in compose, or a mail library, turns on mail with SMTP variables", async () => {
  const compose = await detect(await project({ "go.mod": "module x", "compose.yaml": "services:\n  mail:\n    image: axllent/mailpit:latest\n    ports: ['1025:1025', '8025:8025']\n" }));
  expect(compose.config).toMatchObject({ mail: true, app: { env: { SMTP_HOST: "{{mail.host}}", SMTP_PORT: "{{mail.port}}" } } });
  expect(compose.config.containers).toBeUndefined();
  expect(compose.notes.join("\n")).toContain("axllent/mailpit:latest");
  const node = await detect(await project({ "package.json": JSON.stringify({ scripts: { start: "x" }, dependencies: { nodemailer: "^6" } }) }));
  expect(node.config.mail).toBe(true);
  const plain = await detect(await project({ "package.json": JSON.stringify({ scripts: { start: "x" } }) }));
  expect(plain.config.mail).toBeUndefined();
});

test.each([
  ["Prisma", { "package.json": "{}", "prisma/schema.prisma": 'datasource db {\n  provider = "sqlite"\n  url = env("DATABASE_URL")\n}\n' }, "file:{{db.path}}"],
  ["Rails", { Gemfile: "gem 'rails'\ngem 'sqlite3'\n", "config/database.yml": "default: &default\n  adapter: sqlite3\n" }, "sqlite3:{{db.path}}"],
  ["Django", { "manage.py": "", "mysite/settings.py": "import dj_database_url\nDATABASES = {'default': {'ENGINE': 'django.db.backends.sqlite3'}}" }, "{{db.url}}"],
  ["a Node driver", { "package.json": JSON.stringify({ dependencies: { "better-sqlite3": "^11" } }) }, "{{db.url}}"],
])("detects SQLite from %s, with the URL form the framework reads", async (_, files, url) => {
  const { config, notes } = await detect(await project(files));
  expect((config.db || undefined)?.engine).toBe("sqlite");
  expect(config.app.env?.DATABASE_URL).toBe(url);
  expect(notes.join("\n")).toContain("SQLite");
  expect(() => resolveOptions(config, "/")).not.toThrow();
});

test("a SQLite driver next to a Postgres one isn't taken for the app's database", async () => {
  const { config } = await detect(await project({ "package.json": JSON.stringify({ dependencies: { "better-sqlite3": "^11", pg: "^8" } }) }));
  expect((config.db || undefined)?.engine).toBeUndefined();
});

test("third-party API URLs in .env.example become stubs, and the variables point at them", async () => {
  const { config, notes } = await detect(
    await project({
      "go.mod": "module x",
      ".env.example": [
        "DATABASE_URL=postgres://localhost/app",
        "STRIPE_API_BASE=https://api.stripe.com",
        "export GITHUB_API_URL='https://api.github.com/'",
        "SLACK_WEBHOOK_URL=https://hooks.slack.com/services/x",
        "SENDGRID_ENDPOINT=https://api.sendgrid.com/v3 # mail",
        "APP_URL=https://example.com",
        "INTERNAL_API_URL=http://localhost:4000",
        "USERS_SERVICE_URL=http://users:8080",
      ].join("\n"),
    }),
  );
  expect(config.stubs).toEqual([
    { name: "stripe", upstream: "https://api.stripe.com" },
    { name: "github", upstream: "https://api.github.com" },
    { name: "sendgrid", upstream: "https://api.sendgrid.com" },
  ]);
  expect(config.app.env).toMatchObject({ STRIPE_API_BASE: "{{stub.stripe}}", GITHUB_API_URL: "{{stub.github}}", SENDGRID_ENDPOINT: "{{stub.sendgrid}}/v3" });
  expect(notes.join("\n")).toContain("SLICETEST_RECORD=stripe");
  expect(() => resolveOptions(config, "/")).not.toThrow();
});

test("token issuer settings in .env.example turn on auth instead of becoming stubs", async () => {
  const { config, notes } = await detect(
    await project({
      "go.mod": "module x",
      ".env.example": ["OIDC_ISSUER_URL=https://login.example-idp.com/realms/app", "JWKS_URI=https://login.example-idp.com/certs", "JWT_AUDIENCE=api", "STRIPE_API_BASE=https://api.stripe.com"].join("\n"),
    }),
  );
  expect(config.auth).toBe(true);
  expect(config.app.env).toMatchObject({ OIDC_ISSUER_URL: "{{auth.issuer}}", JWKS_URI: "{{auth.jwks}}", JWT_AUDIENCE: "{{auth.audience}}" });
  expect(config.stubs).toEqual([{ name: "stripe", upstream: "https://api.stripe.com" }]);
  expect(notes.join("\n")).toContain("auth: OIDC_ISSUER_URL, JWKS_URI, JWT_AUDIENCE");
  expect(() => resolveOptions(config, "/")).not.toThrow();
});

test("an audience alone doesn't turn on auth; a JWT library only suggests it", async () => {
  const { config, notes } = await detect(
    await project({ "package.json": JSON.stringify({ scripts: { start: "node s.js" }, dependencies: { jose: "^5" } }), ".env.example": "API_AUDIENCE=x\n" }),
  );
  expect(config.auth).toBeUndefined();
  expect(config.app.env).not.toHaveProperty("API_AUDIENCE");
  expect(notes.join("\n")).toContain("auth: jose is a dependency");
});

test("a Spring Boot app in backend/ with Atlas migrations named in atlas/atlas.hcl and a podman-compose.yml", async () => {
  const root = await project({
    "frontend/package.json": JSON.stringify({ scripts: { dev: "next dev", build: "next build", start: "next start" } }),
    "backend/build.gradle": "plugins { id 'org.springframework.boot' version '3.4.0' }\ndependencies { implementation 'org.springframework.boot:spring-boot-starter-actuator' }",
    "backend/gradlew": "",
    "atlas/atlas.hcl": 'env "local" {\n  migration {\n    dir = "file://migrations"\n  }\n}\n',
    "atlas/migrations/1_init.sql": "",
    "podman-compose.yml": "services:\n  db:\n    image: docker.io/library/postgres:16\n",
  });

  const { config, notes } = await detect(root);

  expect(config).toMatchObject({
    app: {
      cwd: "backend",
      build: process.platform === "win32" ? "gradlew.bat bootJar -q" : "./gradlew bootJar -q",
      command: process.platform === "win32" ? "gradlew.bat bootRun -q" : "./gradlew bootRun -q",
      env: { SERVER_PORT: "{{app.port}}", SPRING_DATASOURCE_URL: "{{db.jdbcUrl}}", SPRING_DATASOURCE_USERNAME: "{{db.user}}", SPRING_DATASOURCE_PASSWORD: "{{db.password}}" },
      ready: { path: "/actuator/health" },
      readyTimeout: 120000,
    },
    db: { image: "docker.io/library/postgres:16", migrate: { atlas: { dir: "file://atlas/migrations" } } },
  });
  expect(config.app.env).not.toHaveProperty("DATABASE_URL");
  expect(notes).toContain("app: in backend/ (app.cwd); commands for it run there");
});

test("Spring Boot waits for readiness, so CommandLineRunners finish before the first scenario", async () => {
  const pom = (deps: string) => `<parent><artifactId>spring-boot-starter-parent</artifactId></parent>${deps}`;
  const actuator = await detect(await project({ "pom.xml": pom("<dependency><artifactId>spring-boot-starter-actuator</artifactId></dependency>") }));
  expect(actuator.config.app).toMatchObject({ ready: { path: "/actuator/health" }, env: { MANAGEMENT_ENDPOINT_HEALTH_PROBES_ENABLED: "true" } });

  const plain = await detect(await project({ "pom.xml": pom("<dependency><artifactId>spring-boot-starter-web</artifactId></dependency>") }));
  expect(plain.config.app.env).not.toHaveProperty("MANAGEMENT_ENDPOINT_HEALTH_PROBES_ENABLED");
  expect(plain.notes.join("\n")).toContain("app: without spring-boot-starter-actuator, the app counts as ready once it answers on its port, before its CommandLineRunner and ApplicationRunner beans have run");
});

test("migrations of an app in a subdirectory are found and run there", async () => {
  const root = await project({
    "package.json": JSON.stringify({ scripts: { prepare: "lefthook install" } }),
    "server/package.json": JSON.stringify({ scripts: { start: "node ." }, devDependencies: { prisma: "6" } }),
    "server/prisma/schema.prisma": "",
  });

  expect((await detect(root)).config).toMatchObject({
    app: { cwd: "server", command: "npm start" },
    db: { migrate: { command: "cd server && npx prisma migrate deploy", inputs: ["server/prisma/migrations"] } },
  });
});

test("a Gradle Spring Boot app in backend/ with its own atlas.hcl and migrations", async () => {
  const root = await project({
    "package.json": JSON.stringify({ scripts: { prepare: "lefthook install" } }),
    "backend/build.gradle.kts": 'plugins { id("org.springframework.boot") version "4.1.1" apply false }',
    "backend/atlas.hcl": 'env "local" {\n  migration {\n    dir = "file://migrations"\n  }\n}\n',
    "backend/migrations/1_users.sql": "",
    "backend/podman-compose.yml": "services:\n  postgres:\n    image: docker.io/library/postgres:16\n",
  });

  expect((await detect(root)).config).toMatchObject({
    app: { cwd: "backend", env: { SERVER_PORT: "{{app.port}}" } },
    db: { image: "docker.io/library/postgres:16", migrate: { atlas: { dir: "file://backend/migrations" } } },
  });
});

test("the first scenario requests the readiness path, and .env.example is read next to the app", async () => {
  const root = await project({
    "backend/pom.xml": "<parent><artifactId>spring-boot-starter-parent</artifactId></parent><dependency><artifactId>spring-boot-starter-actuator</artifactId></dependency>",
    "backend/.env.example": "PAYMENTS_API_URL=https://api.payments.example/v1\n",
  });

  await init(root);

  expect(await readFile(path.join(root, "scenarios", "smoke.scenario.yaml"), "utf8")).toContain("- request: GET /actuator/health");
  expect(parse(await readFile(path.join(root, "slicetest.config.yaml"), "utf8"))).toMatchObject({
    app: { cwd: "backend", env: { PAYMENTS_API_URL: "{{stub.payments}}/v1" } },
    stubs: [{ name: "payments", upstream: "https://api.payments.example" }],
  });
});

test("an app without migrations, database service or database library gets db: false", async () => {
  const root = await project({
    "backend/build.gradle.kts": 'plugins { id("org.springframework.boot") version "3.4.1" }\ndependencies { implementation("org.springframework.boot:spring-boot-starter-web") }',
    "docker-compose.yml": "services:\n  backend:\n    build: { context: ./backend }\n",
  });

  const { config, notes } = await detect(root);

  expect(config.db).toBe(false);
  expect(config.app.env).toEqual({ SERVER_PORT: "{{app.port}}" });
  expect(notes).toContain("db: none (no migrations, no database in compose, no database library), so `db: false`: no container is started");
  // A database library alone keeps the database.
  expect((await detect(await project({ "package.json": JSON.stringify({ scripts: { start: "node ." }, dependencies: { pg: "8" } }) }))).config.db).not.toBe(false);
});

test("the first scenario doesn't insist on 200 at / ", async () => {
  const root = await project({ "go.mod": "module x" });
  await init(root);
  const text = await readFile(path.join(root, "scenarios", "smoke.scenario.yaml"), "utf8");
  expect(text).toContain("      - request: GET /\n        # expect: { status: 200 }");
  expect(parse(text).scenarios[0].steps).toEqual([{ request: "GET /" }]);
});

test("a Next.js SaaS: Drizzle SQL migrations from drizzle.config's out, Neon, Clerk, and SDK hosts as stubs", async () => {
  const root = await project({
    "package.json": JSON.stringify({
      scripts: { build: "next build", start: "next start" },
      dependencies: { next: "15", "@neondatabase/serverless": "0.10", "drizzle-orm": "0.36", "@clerk/nextjs": "7", stripe: "17", "@anthropic-ai/sdk": "0.40" },
      devDependencies: { "drizzle-kit": "0.30" },
    }),
    "drizzle.config.ts": "export default { schema: './db/schema.ts', out: './db/migrations', dialect: 'postgresql' };",
    ".env.example": "STRIPE_SECRET_KEY=sk_test_...\nANTHROPIC_API_KEY=sk-ant-...\n",
  });

  const { config, notes } = await detect(root);

  expect(config).toMatchObject({
    db: { neon: true, migrate: { sql: "db/migrations" } },
    auth: true,
    app: { env: { STRIPE_SECRET_KEY: "sk_test_slicetest", ANTHROPIC_API_KEY: "sk-ant-slicetest", NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsuc2xpY2V0ZXN0LnRlc3Qk", CLERK_SECRET_KEY: "sk_test_slicetest" } },
    stubs: [
      { name: "stripe", hosts: ["api.stripe.com"] },
      { name: "anthropic", hosts: ["api.anthropic.com"] },
      { name: "clerk", hosts: ["api.clerk.com", "clerk.slicetest.test"] },
    ],
  });
  expect(config.app.env).not.toHaveProperty("STRIPE_WEBHOOK_SECRET"); // not in .env.example
  expect(notes).toContain("db: Drizzle, migrations expected in db/migrations/ (drizzle.config's out), which doesn't exist yet: run `npx drizzle-kit generate` and commit them");
});

test("Laravel (Sail): artisan serve, DB_* for the app and its migrations, MAIL_*, and the app's own compose service skipped", async () => {
  const root = await project({
    "composer.json": JSON.stringify({ require: { php: "^8.2", "laravel/framework": "^12.0" } }),
    artisan: "",
    "bootstrap/app.php": "->withRouting(web: __DIR__.'/../routes/web.php', health: '/up')",
    "database/migrations/0001_01_01_000000_create_users_table.php": "",
    ".env.example": "APP_NAME=Laravel\nDB_CONNECTION=pgsql\nAPP_URL=http://localhost\n",
    "compose.yaml": [
      "services:",
      "  laravel.test:",
      "    build: { context: ./vendor/laravel/sail/runtimes/8.4 }",
      "    image: sail-8.4/app",
      "    ports: ['${APP_PORT:-80}:80']",
      "  pgsql:",
      "    image: 'postgres:17'",
      "  mailpit:",
      "    image: 'axllent/mailpit:latest'",
    ].join("\n"),
  });

  const { config, notes } = await detect(root);

  const db = { DB_CONNECTION: "pgsql", DB_HOST: "{{db.host}}", DB_PORT: "{{db.port}}", DB_DATABASE: "{{db.name}}", DB_USERNAME: "{{db.user}}", DB_PASSWORD: "{{db.password}}" };
  expect(config).toMatchObject({
    app: { command: "php artisan serve --host=127.0.0.1 --port={{app.port}} --no-reload", env: { ...db, MAIL_MAILER: "smtp", MAIL_HOST: "{{mail.host}}", APP_KEY: expect.stringMatching(/^base64:/) }, ready: { path: "/up" } },
    db: { image: "postgres:17", migrate: { command: "php artisan migrate --force", inputs: ["database/migrations"], env: db } },
    mail: true,
  });
  expect(Buffer.from((config.app.env!.APP_KEY as string).slice(7), "base64")).toHaveLength(32);
  expect(config.app.env).not.toHaveProperty("DATABASE_URL");
  expect(config.app.env).not.toHaveProperty("SMTP_HOST");
  expect(config).not.toHaveProperty("containers");
  expect(notes.join("\n")).toContain('service "laravel.test" is built from source');
  // The written config is valid.
  expect(() => resolveOptions(config as never, "/")).not.toThrow();
});

test("a new Laravel project on SQLite, and Symfony with Doctrine migrations", async () => {
  const laravel = await detect(
    await project({ "composer.json": JSON.stringify({ require: { "laravel/framework": "^12.0" } }), artisan: "", ".env.example": "DB_CONNECTION=sqlite\n# DB_HOST=127.0.0.1\n", "database/migrations/1.php": "" }),
  );
  expect(laravel.config.db).toMatchObject({ engine: "sqlite", migrate: { env: { DB_CONNECTION: "sqlite", DB_DATABASE: "{{db.path}}" } } });
  expect(laravel.config.app.env).toMatchObject({ DB_CONNECTION: "sqlite", DB_DATABASE: "{{db.path}}" });

  const symfony = await detect(
    await project({ "composer.json": JSON.stringify({ require: { "symfony/framework-bundle": "7.*", "doctrine/doctrine-migrations-bundle": "^3", "doctrine/orm": "^3" } }), "bin/console": "", "public/index.php": "" }),
  );
  expect(symfony.config).toMatchObject({
    app: { command: "php -S 127.0.0.1:{{app.port}} -t public", env: { DATABASE_URL: "{{db.url}}" } },
    db: { migrate: { command: "php bin/console doctrine:migrations:migrate --no-interaction", inputs: ["migrations"] } },
  });
});

test("ASP.NET Core with EF Core: build once, run with ASPNETCORE_URLS, the connection string for the app and dotnet ef", async () => {
  const csproj = (sdk: string, packages: string[]) =>
    `<Project Sdk="${sdk}"><ItemGroup>${packages.map((p) => `<PackageReference Include="${p}" Version="9.0.0" />`).join("")}</ItemGroup></Project>`;
  const root = await project({
    "Shop.sln": "",
    "src/Shop.Api/Shop.Api.csproj": csproj("Microsoft.NET.Sdk.Web", ["Npgsql.EntityFrameworkCore.PostgreSQL", "Microsoft.EntityFrameworkCore.Design"]),
    "src/Shop.Api/appsettings.json": '﻿{ "ConnectionStrings": { "Shop": "Host=localhost;Database=shop" } }',
    "src/Shop.Api/Program.cs": 'app.MapHealthChecks("/healthz");',
    "src/Shop.Api/Migrations/20260101_Init.cs": "",
    "tests/Shop.Api.Tests/Shop.Api.Tests.csproj": csproj("Microsoft.NET.Sdk", ["xunit"]),
  });

  const { config } = await detect(root);

  const conn = { ConnectionStrings__Shop: "{{db.adoNet}}" };
  expect(config).toMatchObject({
    app: {
      build: "dotnet build src/Shop.Api/Shop.Api.csproj -v q",
      command: "dotnet run --project src/Shop.Api/Shop.Api.csproj --no-build --no-launch-profile",
      env: { ASPNETCORE_URLS: "http://127.0.0.1:{{app.port}}", ...conn },
      ready: { path: "/healthz" },
    },
    db: { migrate: { command: "dotnet ef database update --project src/Shop.Api/Shop.Api.csproj", inputs: ["src/Shop.Api/Migrations"], env: conn } },
  });
  expect(config.app.env).not.toHaveProperty("DATABASE_URL");
  expect(config.app.env).not.toHaveProperty("PORT");
});

test("ASP.NET Core on SQLite or MySQL, and without a database", async () => {
  const web = (packages: string[]) => ({ "Api.csproj": `<Project Sdk="Microsoft.NET.Sdk.Web">${packages.map((p) => `<PackageReference Include="${p}" />`).join("")}</Project>` });
  expect((await detect(await project(web(["Microsoft.EntityFrameworkCore.Sqlite"])))).config).toMatchObject({ db: { engine: "sqlite" }, app: { env: { ConnectionStrings__DefaultConnection: "{{db.adoNet}}" } } });
  expect((await detect(await project(web(["Pomelo.EntityFrameworkCore.MySql"])))).config.db).toMatchObject({ engine: "mysql" });
  const none = await detect(await project(web([])));
  expect(none.config.db).toBe(false);
  expect(JSON.stringify(none.config.app.env)).not.toContain("{{db.");
});

test("SQL Server from compose, EF Core or Spring's mssql-jdbc, and its license only when compose already accepts it", async () => {
  const compose = (env: string) => `services:\n  db:\n    image: mcr.microsoft.com/mssql/server:2022-latest\n${env}`;
  const accepted = await detect(await project({ "docker-compose.yml": compose("    environment:\n      ACCEPT_EULA: \"Y\"\n      MSSQL_SA_PASSWORD: x\n") }));
  expect(accepted.config.db).toEqual({ engine: "mssql", image: "mcr.microsoft.com/mssql/server:2022-latest", acceptEula: true });
  const listed = await detect(await project({ "compose.yaml": compose("    environment:\n      - ACCEPT_EULA=Y\n") }));
  expect(listed.config.db).toMatchObject({ acceptEula: true });
  const silent = await detect(await project({ "docker-compose.yml": compose("") }));
  expect(silent.config.db).toEqual({ engine: "mssql", image: "mcr.microsoft.com/mssql/server:2022-latest" });
  expect(silent.notes.join("\n")).toMatch(/db\.acceptEula: true.*go\.microsoft\.com\/fwlink\/\?linkid=857698/);

  const efCore = await detect(await project({ "Api.csproj": '<Project Sdk="Microsoft.NET.Sdk.Web"><PackageReference Include="Microsoft.EntityFrameworkCore.SqlServer" /></Project>' }));
  expect(efCore.config).toMatchObject({ db: { engine: "mssql" }, app: { env: { ConnectionStrings__DefaultConnection: "{{db.adoNet}}" } } });
  expect(efCore.config.db).not.toHaveProperty("acceptEula");
  expect(efCore.notes.join("\n")).toMatch(/npm i -D mssql @testcontainers\/mssqlserver/);

  const spring = await detect(await project({ "pom.xml": "<artifactId>spring-boot-starter-data-jpa</artifactId><artifactId>mssql-jdbc</artifactId><groupId>org.springframework.boot</groupId>" }));
  expect(spring.config).toMatchObject({ db: { engine: "mssql" }, app: { env: { SPRING_DATASOURCE_URL: "{{db.jdbcUrl}}" } } });
  const springGradle = await detect(await project({ "build.gradle.kts": 'plugins { id("org.springframework.boot") }\ndependencies { runtimeOnly("com.microsoft.sqlserver:mssql-jdbc") }' }));
  expect(springGradle.config.db).toMatchObject({ engine: "mssql" });
});

test("SQL Server for Laravel, SQLAlchemy and Django: each framework's own connection, never Postgres's", async () => {
  const mssqlCompose = { "compose.yaml": "services:\n  db:\n    image: mcr.microsoft.com/mssql/server:2022-latest\n" };
  const laravel = await detect(
    await project({ "composer.json": JSON.stringify({ require: { "laravel/framework": "^12.0" } }), artisan: "", ".env.example": "DB_CONNECTION=sqlsrv\n", "database/migrations/1.php": "" }),
  );
  const sqlsrv = { DB_CONNECTION: "sqlsrv", DB_HOST: "{{db.host}}", DB_PORT: "{{db.port}}", DB_DATABASE: "{{db.name}}", DB_USERNAME: "{{db.user}}", DB_PASSWORD: "{{db.password}}", DB_TRUST_SERVER_CERTIFICATE: "true" };
  expect(laravel.config).toMatchObject({ db: { engine: "mssql", migrate: { env: sqlsrv } }, app: { env: sqlsrv } });
  expect(laravel.notes.join("\n")).toMatch(/pdo_sqlsrv.*trust_server_certificate/s);
  const sail = await detect(await project({ "composer.json": JSON.stringify({ require: { "laravel/framework": "^12.0" } }), artisan: "", ".env.example": "DB_CONNECTION=pgsql\n", ...mssqlCompose }));
  expect(sail.config.app.env).toMatchObject({ DB_CONNECTION: "sqlsrv" });

  const odbc = "?driver=ODBC+Driver+18+for+SQL+Server&TrustServerCertificate=yes";
  const pymssql = await detect(await project({ "requirements.txt": "fastapi\nsqlalchemy\npymssql\nalembic\n", "alembic.ini": "[alembic]\nscript_location = alembic\n" }));
  const pymssqlUrl = "mssql+pymssql://{{db.user}}:{{db.password}}@{{db.host}}:{{db.port}}/{{db.name}}";
  expect(pymssql.config).toMatchObject({ db: { engine: "mssql", migrate: { env: { DATABASE_URL: pymssqlUrl } } }, app: { env: { DATABASE_URL: pymssqlUrl } } });
  const pyodbc = await detect(await project({ "requirements.txt": "fastapi\nsqlalchemy\npyodbc\n", ...mssqlCompose }));
  expect(pyodbc.config.app.env).toMatchObject({ DATABASE_URL: `mssql+pyodbc://{{db.user}}:{{db.password}}@{{db.host}}:{{db.port}}/{{db.name}}${odbc}` });

  const pinned = await detect(
    await project({ "manage.py": "os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'mysite.settings')\n", "requirements.txt": "django\nmssql-django\n", "mysite/settings.py": "DATABASES = {'default': {'ENGINE': 'mssql', 'NAME': 'shop'}}\n" }),
  );
  expect(pinned.config.db).toMatchObject({ engine: "mssql" });
  expect(pinned.files?.["slicetest_settings.py"]).toContain('"ENGINE": "mssql",');
  expect(pinned.files?.["slicetest_settings.py"]).toContain('"OPTIONS": {"driver": "ODBC Driver 18 for SQL Server", "extra_params": "TrustServerCertificate=yes"},');
  const stock = await detect(await project({ ...STOCK_DJANGO, ...mssqlCompose }));
  expect(stock.files?.["slicetest_settings.py"]).toContain('"ENGINE": "mssql",');
  const fromUrl = await detect(await project({ "manage.py": "", "requirements.txt": "django\ndj-database-url\nmssql-django\n", "mysite/settings.py": "DATABASES = {'default': dj_database_url.config()}\n" }));
  expect(fromUrl.config).toMatchObject({
    db: { engine: "mssql" },
    app: { env: { DATABASE_URL: "mssqlms://{{db.user}}:{{db.password}}@{{db.host}}:{{db.port}}/{{db.name}}?driver=ODBC+Driver+18+for+SQL+Server&extra_params=TrustServerCertificate%3Dyes" } },
  });
});

test.each([
  ["Bun", { "package.json": JSON.stringify({ scripts: { start: "bun src/index.ts", build: "bun build" } }), "bun.lock": "" }, { command: "bun run start", build: "bun run build" }],
  ["pnpm", { "package.json": JSON.stringify({ scripts: { dev: "tsx watch src" } }), "pnpm-lock.yaml": "" }, { command: "pnpm run dev" }],
  ["Yarn", { "package.json": JSON.stringify({ scripts: { start: "node ." } }), "yarn.lock": "" }, { command: "yarn run start" }],
  ["Deno with a task", { "deno.jsonc": '{\n  // tasks\n  "tasks": { "start": "deno run -A main.ts" }\n}' }, { command: "deno task start" }],
  ["Deno without tasks", { "deno.json": "{}", "server.ts": "" }, { command: "deno run --allow-net --allow-env --allow-read server.ts" }],
])("starts a %s app with its own runner", async (_, files, app) => {
  expect((await detect(await project(files))).config.app).toMatchObject(app);
});

test("Phoenix runs in prod, where runtime.exs reads PORT and DATABASE_URL, and migrates with Ecto", async () => {
  const { config } = await detect(
    await project({ "mix.exs": "defp deps do\n  [{:phoenix, \"~> 1.8\"}, {:ecto_sql, \"~> 3.12\"}, {:postgrex, \">= 0.0.0\"}]\nend", "priv/repo/migrations/20260101_create_users.exs": "" }),
  );
  expect(config).toMatchObject({
    app: { command: "mix phx.server", build: "mix compile", env: { PORT: "{{app.port}}", DATABASE_URL: "{{db.url}}", MIX_ENV: "prod", PHX_SERVER: "true" } },
    db: { migrate: { command: "mix ecto.migrate", inputs: ["priv/repo/migrations"], env: { MIX_ENV: "prod" } } },
  });
  expect(config.app.env!.SECRET_KEY_BASE!.length).toBeGreaterThanOrEqual(64);
  expect(() => resolveOptions(config as never, "/")).not.toThrow();
});

test("Go without a main package to pick and a Rust workspace say what to set", async () => {
  const go = await detect(await project({ "go.mod": "module x", "cmd/a/main.go": "package main\n", "cmd/b/main.go": "package main\n" }));
  expect(go.config.app.command).toBe("go run .");
  expect(go.notes[0]).toContain("no main package at the root or in cmd/*/: set the package in app.command (`go run ./cmd/server`)");

  const rust = await detect(await project({ "Cargo.toml": '[workspace]\nmembers = ["api"]\n' }));
  expect(rust.notes[0]).toContain("Rust workspace (Cargo.toml): add `-p <crate>` to app.command");
});

test("a package.json that isn't valid JSON is named in the error", async () => {
  const root = await project({ "package.json": '{ "name": "x", ' });

  await expect(detect(root)).rejects.toThrow(/^slicetest init: package.json isn't valid JSON \(.*\); fix it, or run init from the folder of the app$/);
});

test("a server framework beats the frontend scripts in its package.json: Laravel's skeleton ships `dev: vite`", async () => {
  const { config } = await detect(
    await project({
      "composer.json": JSON.stringify({ require: { "laravel/framework": "^12.0" } }),
      artisan: "",
      "package.json": JSON.stringify({ scripts: { build: "vite build", dev: "vite" } }),
      ".env.example": "DB_CONNECTION=sqlite\n",
    }),
  );
  // The build stays: Blade's @vite fails without the manifest it writes.
  expect(config.app).toMatchObject({ command: "php artisan serve --host=127.0.0.1 --port={{app.port}} --no-reload", build: "npm run build" });

  const rails = await detect(await project({ Gemfile: "gem 'rails'\n", "package.json": JSON.stringify({ scripts: { start: "esbuild --watch", dev: "vite" } }) }));
  expect(rails.config.app.command).toMatch(/^bin\/rails server /);
  const django = await detect(await project({ "manage.py": "", "package.json": JSON.stringify({ scripts: { dev: "webpack serve" } }) }));
  expect(django.config.app.command).toMatch(/^python manage\.py runserver /);
});

test("a `dev` script that only runs a bundler isn't the app; a dev server of a Node framework still is", async () => {
  const fastapi = await detect(await project({ "requirements.txt": "fastapi\nuvicorn\n", "package.json": JSON.stringify({ scripts: { dev: "vite", build: "vite build" } }) }));
  expect(fastapi.config.app.command).toBe("uvicorn main:app --port {{app.port}}");
  const next = await detect(await project({ "package.json": JSON.stringify({ scripts: { dev: "next dev" } }) }));
  expect(next.config.app.command).toBe("npm run dev");
  const express = await detect(await project({ "requirements.txt": "flask\n", "package.json": JSON.stringify({ scripts: { start: "node server.js" } }) }));
  expect(express.config.app.command).toBe("npm start");
});

test.each([
  ["the standard library's sqlite3", { "requirements.txt": "flask\n", "app.py": "import sqlite3\n" }],
  ["a SQLite URL in the code", { "requirements.txt": "fastapi\nsqlalchemy\n", "app/database.py": 'URL = os.getenv("DATABASE_URL", "sqlite:///./app.db")\n' }],
])("Python on %s runs on SQLite", async (_, files) => {
  const { config } = await detect(await project(files));
  expect(config.db).toMatchObject({ engine: "sqlite" });
  expect(config.app.env).toMatchObject({ DATABASE_URL: "{{db.url}}" });
});

test("a Postgres driver next to a SQLite URL means Postgres: the URL is usually a local default", async () => {
  const { config } = await detect(await project({ "requirements.txt": "fastapi\nsqlalchemy\npsycopg2-binary\n", "main.py": 'URL = os.getenv("DATABASE_URL", "sqlite:///./app.db")\n' }));
  expect(config.db).not.toMatchObject({ engine: "sqlite" });
});

test.each([
  ["psycopg", "postgresql+psycopg"],
  ["psycopg[binary]", "postgresql+psycopg"],
  ["asyncpg", "postgresql+asyncpg"],
])("SQLAlchemy with %s gets the driver in its URL, for the app and for Alembic", async (driver, scheme) => {
  const { config } = await detect(await project({ "requirements.txt": `sqlalchemy\n${driver}\nalembic\nfastapi\n`, "alembic.ini": "[alembic]\nscript_location = alembic\n" }));
  const url = `${scheme}://{{db.user}}:{{db.password}}@{{db.host}}:{{db.port}}/{{db.name}}`;
  expect(config.app.env).toMatchObject({ DATABASE_URL: url });
  expect(config.db).toMatchObject({ migrate: { command: "alembic upgrade head", env: { DATABASE_URL: url } } });
});

test("SQLAlchemy with psycopg2, the default driver of postgresql://, takes {{db.url}} as it is", async () => {
  const { config } = await detect(await project({ "requirements.txt": "sqlalchemy\npsycopg2-binary\nfastapi\n" }));
  expect(config.app.env).toMatchObject({ DATABASE_URL: "{{db.url}}" });
});

const STOCK_DJANGO = { "manage.py": "os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'mysite.settings')\n", "mysite/settings.py": "DATABASES = {'default': {'ENGINE': 'django.db.backends.sqlite3', 'NAME': BASE_DIR / 'db.sqlite3'}}\n" };

test("Django settings that don't read DATABASE_URL get a settings module for tests, so migrate can't reach the project's own database", async () => {
  const root = await project(STOCK_DJANGO);
  const { config, files, notes } = await detect(root);

  const dbEnv = { DJANGO_SETTINGS_MODULE: "slicetest_settings", SLICETEST_DB_NAME: "{{db.path}}" };
  expect(config.db).toMatchObject({ engine: "sqlite", migrate: { command: "python manage.py migrate", env: dbEnv } });
  expect(config.app.env).toMatchObject(dbEnv);
  expect(config.app.env).not.toHaveProperty("DATABASE_URL");
  expect(files?.["slicetest_settings.py"]).toContain("from mysite.settings import *");
  expect(files?.["slicetest_settings.py"]).toContain('"ENGINE": "django.db.backends.sqlite3"');
  expect(notes.join("\n")).toContain("slicetest_settings.py");

  const written = await init(root);
  expect(written.files).toContain("slicetest_settings.py");
  expect(await readFile(path.join(root, "slicetest_settings.py"), "utf8")).toContain("from mysite.settings import *");
});

test("that settings module follows the engine, and isn't written over one you changed", async () => {
  const root = await project({
    "manage.py": "os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'config.settings.local')\n",
    "config/settings/local.py": "DATABASES = {'default': {'ENGINE': 'django.db.backends.postgresql', 'HOST': 'db.internal'}}\n",
    "requirements.txt": "django\npsycopg[binary]\n",
    "slicetest_settings.py": "# mine\n",
  });
  const { config, files } = await detect(root);
  expect(config.db).not.toHaveProperty("engine", "sqlite");
  expect(config.app.env).toMatchObject({ DJANGO_SETTINGS_MODULE: "slicetest_settings", SLICETEST_DB_NAME: "{{db.name}}", SLICETEST_DB_HOST: "{{db.host}}", SLICETEST_DB_PORT: "{{db.port}}", SLICETEST_DB_USER: "{{db.user}}", SLICETEST_DB_PASSWORD: "{{db.password}}" });
  expect(files?.["slicetest_settings.py"]).toContain("from config.settings.local import *");
  expect(files?.["slicetest_settings.py"]).toContain('"ENGINE": "django.db.backends.postgresql"');

  const written = await init(root);
  expect(written.files).not.toContain("slicetest_settings.py");
  expect(await readFile(path.join(root, "slicetest_settings.py"), "utf8")).toBe("# mine\n");
});

test("Django settings that read DATABASE_URL are left to do so", async () => {
  const { config, files } = await detect(
    await project({ "manage.py": "", "requirements.txt": "django\ndj-database-url\npsycopg[binary]\n", "mysite/settings.py": "DATABASES = {'default': dj_database_url.config()}\n" }),
  );
  expect(config.app.env).toMatchObject({ DATABASE_URL: "{{db.url}}" });
  expect(config.app.env).not.toHaveProperty("DJANGO_SETTINGS_MODULE");
  expect(files).toBeUndefined();
});

test("Prisma's directUrl and shadowDatabaseUrl names get the test database too, for the app and for prisma migrate", async () => {
  const schema = `datasource db {
  provider  = "postgresql"
  url       = env("POSTGRES_PRISMA_URL")
  directUrl = env("POSTGRES_URL_NON_POOLING") // pooled for the app, direct for migrations
  shadowDatabaseUrl = env("SHADOW_URL")
}
generator client { provider = "prisma-client-js" }
`;
  const { config, notes } = await detect(await project({ "package.json": JSON.stringify({ scripts: { start: "node ." } }), "prisma/schema.prisma": schema }));

  const url = { POSTGRES_PRISMA_URL: "{{db.url}}", POSTGRES_URL_NON_POOLING: "{{db.url}}", SHADOW_URL: "{{db.url}}" };
  expect(config.app.env).toMatchObject({ DATABASE_URL: "{{db.url}}", ...url });
  // The migration command gets DATABASE_URL on its own, but not the app's `env`.
  expect(config.db).toMatchObject({ migrate: { command: "npx prisma migrate deploy", env: url } });
  expect(notes).toContain("db: Prisma's schema reads POSTGRES_PRISMA_URL, POSTGRES_URL_NON_POOLING and SHADOW_URL, so the app and prisma migrate get the test database in each");
});

test("a Prisma schema that only reads DATABASE_URL gets no extra variables, and a SQLite one gives them its file URL", async () => {
  const plain = await detect(await project({ "package.json": "{}", "prisma/schema.prisma": 'datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\n' }));
  expect(plain.config.db).toEqual({ migrate: { command: "npx prisma migrate deploy", inputs: ["prisma/migrations"] } });
  expect(plain.notes.join("\n")).not.toContain("Prisma's schema reads");

  const sqlite = await detect(await project({ "package.json": "{}", "prisma/schema.prisma": 'datasource db {\n  provider = "sqlite"\n  url = env("LOCAL_DB")\n}\n' }));
  expect(sqlite.config.app.env).toMatchObject({ DATABASE_URL: "file:{{db.path}}", LOCAL_DB: "file:{{db.path}}" });
});

const gradlew = process.platform === "win32" ? "gradlew.bat" : "./gradlew";
const catalog = (plugin: string) => `[versions]\nspringBoot = "4.0.0"\n[plugins]\n${plugin}\n`;

test("Spring Boot applied by a convention plugin in build-logic to one subproject: that module is built and run", async () => {
  const root = await project({
    "gradlew": "",
    "settings.gradle.kts": 'pluginManagement { includeBuild("build-logic") }\nrootProject.name = "shop"\ninclude("core", "boot")\n',
    "build.gradle.kts": 'plugins { id("conventions.java") apply false }\n',
    "build-logic/build.gradle.kts": 'plugins { `kotlin-dsl` }\ndependencies { implementation(libs.spring.boot.plugin) }\n',
    "build-logic/src/main/kotlin/conventions.java.gradle.kts": "plugins { java }\n",
    "build-logic/src/main/kotlin/conventions.boot-application.gradle.kts": 'plugins {\n  id("conventions.java")\n  id("org.springframework.boot")\n}\n',
    "gradle/libs.versions.toml": catalog('spring-boot = { id = "org.springframework.boot", version.ref = "springBoot" }'),
    "core/build.gradle.kts": 'plugins { id("conventions.java") }\n',
    "boot/build.gradle.kts": 'plugins { id("conventions.boot-application") }\ndependencies { implementation(project(":core"))\n  implementation("org.springframework.boot:spring-boot-starter-actuator") }\n',
    "compose.yaml": "services:\n  db:\n    image: postgres:16\n",
  });

  const { config, notes } = await detect(root);

  expect(config.app).toMatchObject({
    build: `${gradlew} :boot:bootJar -q`,
    command: `${gradlew} :boot:bootRun -q`,
    env: { SERVER_PORT: "{{app.port}}", SPRING_DATASOURCE_URL: "{{db.jdbcUrl}}", SPRING_DATASOURCE_USERNAME: "{{db.user}}", SPRING_DATASOURCE_PASSWORD: "{{db.password}}" },
    ready: { path: "/actuator/health" },
    readyTimeout: 120000,
    scope: "worker",
  });
  expect(config.app.env).not.toHaveProperty("DATABASE_URL");
  expect(notes).toContain("app: Spring Boot (Gradle), the module :boot applies the Spring Boot plugin (through build-logic's conventions.boot-application)");
});

test("Spring Boot applied through the version catalog's plugin alias, or by name in the subproject", async () => {
  const viaAlias = await detect(
    await project({
      "settings.gradle.kts": 'include("api")\n',
      "build.gradle.kts": "// nothing here\n",
      "gradle/libs.versions.toml": catalog('spring-boot = { id = "org.springframework.boot", version.ref = "springBoot" }\nspring-dependency-management = { id = "io.spring.dependency-management", version = "1.1.7" }'),
      "api/build.gradle.kts": "plugins {\n  alias(libs.plugins.spring.boot)\n  alias(libs.plugins.spring.dependency.management)\n}\n",
    }),
  );
  expect(viaAlias.config.app).toMatchObject({ build: "gradle :api:bootJar -q", command: "gradle :api:bootRun -q", env: { SERVER_PORT: "{{app.port}}" } });

  const byName = await detect(await project({ "settings.gradle": "include 'services:orders'\n", "build.gradle": "", "services/orders/build.gradle": "plugins { id 'org.springframework.boot' version '3.4.0' }\n" }));
  expect(byName.config.app).toMatchObject({ command: "gradle :services:orders:bootRun -q" });
});

test("several modules that apply Spring Boot leave the module to you, and the note says so", async () => {
  const several = await detect(
    await project({
      "settings.gradle.kts": 'include("a", "b")\n',
      "build.gradle.kts": "",
      "a/build.gradle.kts": 'plugins { id("org.springframework.boot") version "3.4.0" }\n',
      "b/build.gradle.kts": 'plugins { id("org.springframework.boot") version "3.4.0" }\n',
    }),
  );
  expect(several.config.app).toMatchObject({ command: "gradle bootRun -q", env: { SERVER_PORT: "{{app.port}}" } });
  expect(several.notes).toContain("app: Spring Boot (Gradle), but several modules apply the Spring Boot plugin (a, b): bootRun at the root would start them all. Put the one to run in app.build and app.command (`gradle :a:bootRun -q`)");
});

test("a multi-module Gradle build where nothing applies Spring Boot stays a plain Gradle project", async () => {
  const { config, notes } = await detect(
    await project({
      "settings.gradle.kts": 'include("lib")\n',
      "build.gradle.kts": "",
      "build-logic/build.gradle.kts": 'dependencies { implementation("org.springframework.boot:spring-boot-gradle-plugin:4.0.0") }\n',
      "lib/build.gradle.kts": 'plugins { `java-library` }\ndependencies { api("org.springframework.boot:spring-boot-starter-json:4.0.0") }\n',
    }),
  );

  expect(config.app.command).toBe("gradle run -q");
  expect(notes).toContain("app: Gradle project. Check the command; the app must listen on the port in {{app.port}}");
});

test.each([
  ["Flask finds app.py by itself", "flask", { "app.py": "from flask import Flask\napp = Flask(__name__)\n" }, "flask run --port {{app.port}}"],
  ["Flask in main.py", "flask", { "main.py": "from flask import Flask\n\napp = Flask(__name__)\n" }, "flask --app main run --port {{app.port}}"],
  ["a Flask factory in a package", "flask", { "shop/__init__.py": "def create_app(config=None):\n    pass\n" }, "flask --app shop run --port {{app.port}}"],
  ["a Flask app under another name", "flask", { "server.py": "api = Flask(__name__)\n" }, "flask --app server:api run --port {{app.port}}"],
  ["FastAPI in app/main.py", "fastapi\nuvicorn", { "app/main.py": "app = FastAPI(title=\"x\")\n" }, "uvicorn app.main:app --port {{app.port}}"],
  ["FastAPI in api.py", "fastapi", { "api.py": "service: FastAPI = FastAPI()\n" }, "uvicorn api:service --port {{app.port}}"],
  ["a test's app is not the app", "flask", { "tests/conftest.py": "app = Flask(__name__)\n" }, "flask run --port {{app.port}}"],
] as const)("the Python module is found: %s", async (_, requirements, files, command) => {
  const { config } = await detect(await project({ "requirements.txt": `${requirements}\n`, ...files }));
  expect(config.app.command).toBe(command);
});

test.each([
  ["google-genai", { "requirements.txt": "flask\ngoogle-genai>=0.3\n" }],
  ["@google/genai", { "package.json": JSON.stringify({ scripts: { start: "node ." }, dependencies: { "@google/genai": "1" } }) }],
])("%s becomes a stub on the Gemini API", async (_, files) => {
  const { config } = await detect(await project({ ...files, ".env.example": "GEMINI_API_KEY=\n" }));
  expect(config.stubs).toContainEqual({ name: "gemini", hosts: ["generativelanguage.googleapis.com"] });
  expect(config.app.env).toMatchObject({ GEMINI_API_KEY: "slicetest" });
});

test("a Python project's stub is named after its PyPI package, not the npm one", async () => {
  const { notes } = await detect(await project({ "requirements.txt": "flask\ngoogle-genai\nanthropic\n" }));
  expect(notes).toContain("stubs.gemini: google-genai calls generativelanguage.googleapis.com; the stub answers there (register its routes in scenarios)");
  expect(notes).toContain("stubs.anthropic: anthropic calls api.anthropic.com; the stub answers there (register its routes in scenarios)");
});

test("a directory that isn't a Python name doesn't become a module to import", async () => {
  const root = await project({ "my-service/app.py": "app = Flask(__name__)\n" });
  expect(await pythonAppModule(root, "Flask")).toBeUndefined();
});
