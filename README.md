# slicetest

[![CI](https://github.com/revo1290/slicetest/actions/workflows/ci.yml/badge.svg)](https://github.com/revo1290/slicetest/actions/workflows/ci.yml) [![CodeQL](https://github.com/revo1290/slicetest/actions/workflows/codeql.yml/badge.svg)](https://github.com/revo1290/slicetest/actions/workflows/codeql.yml) [![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/revo1290/slicetest/badge)](https://scorecard.dev/viewer/?uri=github.com/revo1290/slicetest) [![npm](https://img.shields.io/npm/v/slicetest)](https://www.npmjs.com/package/slicetest) [![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[日本語の README](README.ja.md) · [Getting started](docs/getting-started.md) · [Report a bug / 不具合報告](https://github.com/revo1290/slicetest/issues/new/choose) · [Contributing / 貢献ガイド](CONTRIBUTING.md)

Tests that sit between unit tests and end-to-end tests, for apps written in any language or framework.

slicetest starts your app as a real process, points it at a real Postgres (or MySQL, SQL Server, or SQLite) and at stub servers for the services it calls, and lets you check all three sides in one scenario:

```ts
import { expect } from "vitest";
import { scenario } from "slicetest";

scenario("creating a poll stores it and notifies Slack", async ({ http, db, stub }) => {
  stub("slack").on("POST", "/hook").reply(200, "ok");

  const res = await http.post("/polls", { title: "Dogs or cats?", a: "Dogs", b: "Cats" });

  expect(res).toHaveStatus(201);
  await expect(db).toHaveRow("polls", { title: "Dogs or cats?" });
  expect(stub("slack")).toHaveReceived("POST", "/hook", { json: { text: "New poll: Dogs or cats?" } });
});
```

No browser, no mocked database, no hooks inside your app. The app only has to read its port, database URL and outbound base URLs from environment variables. (State the app keeps in memory is the one thing that may need your help: [state between scenarios](docs/state-isolation.md).)

## Quick start

```sh
npm i -D slicetest vitest   # no package.json (Python, Go, …)? run `npm init -y` first
npx slicetest init --run    # detect the stack, write the config and a first scenario, check, run
npx slicetest --watch       # then edit the app or a scenario, and it runs again
```

The database runs in Docker or Podman, or from PostgreSQL installed on the machine; SQLite needs neither. Next: [Getting started](docs/getting-started.md), and [what `init` detects](#what-slicetest-init-detects).

## Why, and when not to use it

Testing an API against a real server, a real database and stubbed third parties is an established approach, and most stacks can do it already ([Spring Boot](https://docs.spring.io/spring-boot/reference/testing/index.html) starts a real server in tests and [integrates with Testcontainers](https://docs.spring.io/spring-boot/reference/testing/testcontainers.html); [Playwright has API testing](https://playwright.dev/docs/api-testing); [WireMock](https://wiremock.org/docs/simulating-faults/) stubs HTTP services and simulates faults). slicetest doesn't claim something only it can do. It bundles the parts you'd otherwise assemble per project, for any language the app is written in: starting the app, the database and the stubs, resetting them between scenarios, checking the three boundaries in one scenario, and explaining a failure.

The usual labels mix up three separate questions: is anything mocked, is a real server running, and how much does the test cover. Side by side:

| Approach | Mainly checks | Strong at | Limits |
|---|---|---|---|
| Function / class tests | Logic, boundaries, exception branches | Control over internal dependencies | Real connections and SQL need a separate check |
| API integration tests you already have | HTTP, the app, a real DB, calls to external services | Fit with your existing framework | Starting, resetting and diagnosing is yours to build, depending on the setup |
| slicetest | The same API-level tests, plus environment management and diagnostics | Several checks in one scenario; the same scenarios for any language | Reaching into the app's internals, or a dependency it doesn't support, takes extra design |
| Browser E2E | From UI actions through the main flows | What happens in the browser | Poor at controlling fine-grained internal state |

What slicetest keeps real: the HTTP server, the SQL and the migrations. What it replaces: services you don't own, with stubs. With OpenAPI specs it also checks that your stubs' replies could come from the real service, within what the spec documents ([what each check does and doesn't guarantee](docs/guarantees.md)).

Whether it's worth adopting depends on what you have:

| Team or use | Verdict |
|---|---|
| No test setup for the API, the DB and external calls | A small trial fits |
| Several languages, and you want one way to test all of them | A comparatively strong candidate |
| Failures take long to investigate in logs and the DB | Worth measuring what the combined output saves |
| Spring (or similar) integration tests that already run stably | Don't plan to replace them; measure what slicetest would add |
| Many branches of internal logic to cover | Unit tests first |
| The UI, or a real identity provider or external API | Browser E2E, or a check against the real service, alongside |

Not measured yet: whether it is faster than other setups, cheaper to maintain, or stable over long use on real projects. The one comparison made so far (the same nine checks on a Spring Boot app, written with JUnit + Testcontainers + WireMock and with slicetest; run times, flaky runs, injected faults, and what each failure shows) is in [examples/comparison](examples/comparison/README.md), with its limits: one machine, one small app, both suites by one author. The speeds quoted below are narrow measurements, with their conditions.

The database is reset between scenarios with `TRUNCATE ... RESTART IDENTITY CASCADE` over the tables that hold rows or used their ids, and the app keeps its connections, so this works with any driver or ORM. In the spike that chose this (one table, 20 runs, median, a Postgres container on a laptop) the reset took 1.5 ms; dropping and re-creating the database took about 130 ms and crashed some apps when their pooled connections were cut. That is the reset step alone, not a test run's time; with the table list read at every reset (three small tables, 300 resets) it took 2.0 ms. On a generated schema of 500 tables, a reset after a scenario that wrote one table that nothing references took 21 ms in a `postgres:19-alpine` container, and a run of 200 such scenarios on 4 workers 10 s; a scenario that writes a table every other table references empties them all, about 300 ms with 500 tables ([examples/scale](examples/scale/README.md), one machine, with its limits). **Of the app's own state, only what is in the database is reset by default**: whatever the app keeps in memory or does in the background survives into the next scenario unless you say otherwise ([state between scenarios](docs/state-isolation.md)).

## What `slicetest init` detects

`init` without `--run` only writes the files. When `doctor` finds something to fix, `init --run` stops and says what; when the first run fails, the config stays and the output says why. A walk-through from an empty project to a scenario of your own is in [Getting started](docs/getting-started.md).

`init` recognises Node (`npm start`, or Bun, pnpm or Yarn from the lockfile), Deno, Phoenix, Django, FastAPI, Flask, Rails, Laravel, Symfony, plain PHP, Spring Boot, ASP.NET Core, Go (the main package at the root or in `cmd/<name>`) and Rust apps (both compiled once before the workers start); Atlas, Prisma, Alembic, Django, Rails, Laravel, Doctrine, EF Core, Ecto, Drizzle, Knex and plain SQL migrations (golang-migrate, goose, sqlx, Diesel and dbmate layouts in `migrations/`, `db/migrations/` or `sql/migrations/`); and an `openapi.yaml`. From `compose.yaml` / `docker-compose.yml`, the database service sets `db.image` (and `db.engine: mysql` for MySQL or MariaDB, `db.engine: mssql` for SQL Server, with `acceptEula: true` only when that service already sets `ACCEPT_EULA=Y`), and Redis, Valkey, Mongo, Elasticsearch, MinIO, RabbitMQ and other services with a port become [`containers`](#containers-redis-search-s3-and-other-dependencies), with a reset command where one is known and the usual variable (`REDIS_URL`, `S3_ENDPOINT`, …) passed to the app. A mail catcher there (Mailpit, MailHog, MailDev, smtp4dev, …) or a mail library turns on [`mail`](#mail-catch-what-the-app-sends). SQL Server is also picked up from EF Core's `Microsoft.EntityFrameworkCore.SqlServer`, Spring's `mssql-jdbc`, `pymssql`, `mssql-django` or Laravel's `DB_CONNECTION=sqlsrv`, leaving the license for you to accept, and Laravel, SQLAlchemy and Django get SQL Server's connection settings. SQLite is picked up from Prisma's provider, Rails' `database.yml`, Django's settings or a SQLite driver, with `DATABASE_URL` in the form the framework reads (`file:…`, `sqlite3:…`). And third-party API URLs in `.env.example` (`STRIPE_API_BASE=https://api.stripe.com`) become stubs [recorded from that service](#recording-a-real-service), with the variable pointed at the stub, while local addresses, databases and your own URLs are left alone. Token issuer settings there (`OIDC_ISSUER`, `AUTH0_DOMAIN`, `JWKS_URL`, `JWT_AUDIENCE`, …) turn on [`auth`](#auth-a-real-openid-issuer-tokens-with-any-claims) and point at slicetest's issuer instead of becoming stubs. A Django project whose settings name their own database gets a `slicetest_settings.py` that swaps in the test database, so neither `migrate` nor the app can reach yours (settings that read `DATABASE_URL` are left alone); SQLAlchemy projects on psycopg 3, asyncpg or PyMySQL get a `DATABASE_URL` that names the driver. Every guess is listed as a comment in the config. Which of these are run for real, rather than only detected, is in [Compatibility](#compatibility-and-releases).

## What it bundles

- **One scenario, three boundaries.** Assert on the HTTP response, the rows in the real database and the calls to third-party APIs in the same test, in any language the app is written in.
- **`db.changes()`**: a diff of every row the scenario inserted, updated or deleted. `toEqual` on it catches writes you didn't expect.
- **Stubs checked against the provider's spec.** Give a stub the provider's OpenAPI spec, and a canned reply that contradicts what the spec documents (a status or body the real service doesn't list) fails the test. The spec has to be right and complete for this to mean much. The run also lists which of the provider's operations the app depends on, flagging deprecated ones.
- **Whole-scenario snapshots.** `expect(await trace()).toMatchSnapshot()` pins the responses, the outbound calls and the database changes in one reviewable file, with dates and UUIDs masked.
- **Record the real service once, replay offline.** Point a stub at the real API with `SLICETEST_RECORD=1`, or import a HAR file saved from the browser, commit the YAML it writes, and later runs are offline and deterministic. A replay is the service as it was when recorded: re-record now and then to notice changes.
- **OpenAPI coverage** of your own API: which documented responses (operation and status) some scenario produced, across all scenarios. It isn't code or business-rule coverage. `slicetest gen --uncovered` scaffolds scenarios for what's missing.
- **See what a change did before writing the test.** `npx slicetest session` keeps the app, database and stubs running; each `session request` reports the response, the rows written, the stub calls, the SQL and the app's output for that request alone, and `session save` turns the requests into a scenario.
- **Record instead of write.** `npx slicetest record` puts a proxy in front of the app: click through a flow, press Enter, and get a replayable YAML scenario with the stubs' answers, the responses, captured ids and the database changes. Send requests to the printed proxy URL.
- **Readable in CI.** On GitHub Actions, failing YAML steps are annotated in the pull request on the line that failed, and the job summary shows the OpenAPI coverage table and a sequence diagram of each failed scenario.
- **Diagrams regenerated from each run.** `--diagrams docs/flows` writes a Mermaid sequence diagram of every scenario (app, stubs, mail, database), regenerated from what really happened on each run.
- **A report to look back at.** `--report out/report` writes one HTML file: every scenario with its calls to the app and the stubs in time order, the bodies, the rows it changed and, for a failure, the message and the output slicetest printed. [Details](#html-report-of-a-run---report).
- **Races on purpose.** `http.concurrently(10, ...)` and `toHaveStatuses({ 201: 1, 409: 9 })` turn "what if two people click at once" into a test against the real database.
- **Mail as a fourth boundary.** `mail: true` catches the app's SMTP traffic in-process, decoded, with the links pulled out, so a sign-up test can follow the confirmation link.
- **Real token verification, any user.** `auth: true` gives the app an OpenID issuer with a JWKS, so JWT checks stay on in tests, and scenarios mint tokens with any claims, including expired or foreign-signed ones.
- **Webhooks signed like the real sender.** Stripe, GitHub, Slack, Shopify and Standard Webhooks signatures, plus forged and replayed deliveries, so signature checks are tested instead of bypassed.
- **Reproducible chaos.** Stubs can fail the first calls, drop connections or add latency, from a seed the failure output prints, so a resilience test that fails once fails again on demand.
- **GraphQL on both sides.** Stubs answer by operation name and variables rather than by path, and `toHaveGraphQLData()` fails on the `errors` a GraphQL server returns with status 200.
- **gRPC on both sides.** Give a stub the provider's `.proto` files and it is a gRPC server, with unary and server-streaming replies, error statuses and chaos; give the config your own and scenarios call the app with `grpc.call()`. Every message is checked against the files, an unmatched call names the closest method and the first differing field, and the run ends with method coverage.
- **Forms as a browser sends them.** `http.submit()` presses a button on a server-rendered page, hidden fields included, so CSRF tokens and Next.js server actions work without knowing their internals.
- **Hard-coded APIs, stubbed anyway.** `hosts: [api.github.com]` catches calls to URLs written in the code or built into a framework, over HTTPS, from Node, Python, Go, Ruby or the JVM, with no change to the app. Redirects to those hosts are followed to the stub, so OAuth logins run end to end.
- **N+1 detection for any stack.** A wire-protocol proxy records the SQL the app runs, so query counts are asserted at the HTTP boundary, whatever the ORM or language.
- **Postgres, MySQL, SQL Server or SQLite**, with the same scenarios and the same helpers on all four, plus Redis, MinIO or any other `containers` reset between scenarios.
- **Cheap resets.** `TRUNCATE` (`DELETE` on SQL Server, which refuses to truncate a referenced table) between scenarios with the app still running, on Postgres, MySQL and SQL Server only of the tables that hold rows or used their ids (about 1.5 ms in the spike above), and a cached migrated template, so the second run skips container start-up and migrations. For apps that need their process restarted or their in-memory state cleared too: `restart`, `reset` and `idle` ([state between scenarios](docs/state-isolation.md)).

## Install

```sh
npm i -D slicetest vitest
```

You also need Docker or Podman, or PostgreSQL installed on the machine (`npx slicetest doctor` checks). slicetest finds a running Podman machine on its own (on Windows too). Alternatively, pass `db.url` or set `SLICETEST_DATABASE_URL` to use an existing Postgres server, for example a CI service container.

### Without Docker: PostgreSQL installed on the machine

Where no container runtime answers (a coding agent's cloud sandbox, a Windows laptop, a machine without Docker), slicetest starts PostgreSQL from binaries installed on the machine instead, with nothing to configure: the same migrated template, clones and resets, on a throwaway cluster in the system temp directory. Where a container runtime answers, nothing changes. It looks on `PATH`, then asks `pg_config --bindir`, then looks where packages and installers put each version: `/usr/lib/postgresql/*/bin` (Debian, Ubuntu), `/usr/pgsql-*/bin` (PGDG RPMs), Homebrew's `postgresql@*`, Postgres.app, and `Program Files\PostgreSQL\*\bin` (the Windows installer). With several versions, it takes the one `db.image` names (`postgres:19-alpine` → 17), else the newest; `doctor` warns when the version differs from the image, or when the image adds extensions (pgvector, PostGIS) the installed server may not have.

- `db.server: local` (or `SLICETEST_DB_SERVER=local` for a whole CI job) always uses the installed PostgreSQL, `container` always a container; the default `auto` is the container, else the installed server. Postgres only: MySQL and SQL Server still need a container or `db.url`.
- The cluster doesn't wait for the disk (`fsync`, `synchronous_commit` and `full_page_writes` off, `initdb --no-sync`): it is thrown away, the same call as for SQLite. It listens on `127.0.0.1` only, with `trust` authentication for the `postgres` superuser, and is created with `--no-locale` (C collation: `ORDER BY` on text sorts by byte, where the `postgres` image sorts by `en_US.utf8`).
- PostgreSQL refuses to run as root, which is how many sandboxes and containers run. Then the server runs as the existing `postgres` user, else `nobody`; no user is created.
- With `db.reuse` (on, locally), the cluster and its cached templates stay in the temp directory (`slicetest-pg<major>-<hash>`) and the server is left running between runs, as a reused container is; a run with unchanged migrations then starts nothing. To start clean: `pg_ctl stop -D <that directory>/data` and remove the directory. Without `reuse` (in CI), each run makes its own cluster and removes it at the end, also when the run is killed without running its handlers (a small `node` process stops it with `pg_ctl` and removes the directory, as it does for apps and containers).

### MySQL

Set `db: { engine: "mysql" }` (or give a `mysql://` URL) and install the driver:

```sh
npm i -D mysql2 @testcontainers/mysql   # the second is only needed without db.url
```

`mysql2` 3.26 and later won't fetch the server's RSA key over plain TCP unless told to (see the [mysql2 advisory](https://github.com/sidorares/node-mysql2/security/advisories/GHSA-cc6q-ch5m-cffx)). slicetest allows it only for a `db.url` on this machine (`localhost`, `127.x.x.x`, `::1`), which is where the container it starts answers. For a MySQL server elsewhere, connect over TLS or add `?allowPublicKeyRetrieval=true` to `db.url` yourself; a URL that already sets `ssl`, `allowPublicKeyRetrieval` or `serverPublicKey` is left as it is.

**MariaDB** answers the same protocol, and slicetest runs the MySQL scenarios against it through `db.url` (`mysql://root:pw@127.0.0.1:3306`, with `db.engine: mysql`); CI runs the fixture and reset tests on MariaDB 10.11 and 11.4, as well as MySQL 8.0 and 8.4. Through a container, `db.image: mariadb:11.4` starts the image with the same `MYSQL_*` variables the MySQL image reads; that route isn't covered by CI, so run `slicetest doctor` first. The driver tells the two apart by the version the server reports.

Everything works the same: `mysql:9.7` in a container, a migrated template cloned per worker (tables, foreign keys, views and triggers; stored routines are not copied), a `TRUNCATE` reset that only touches tables that were written to, and `db.*` helpers whose rows look like Postgres's (`BOOLEAN` as `true`/`false`, `BIGINT` ids as numbers, `DATETIME` in UTC). Only the SQL you write yourself differs: `?` placeholders in `db.query` and YAML `sql` steps. `db.schemas` defaults to the database in the URL. `SLICETEST_DATABASE_URL` is only used by projects on the same engine as its scheme, so a CI job can provide one Postgres server while a MySQL project starts its own container.

### SQL Server

Set `db: { engine: "mssql" }` (or give a `sqlserver://` URL) and install the driver:

```sh
npm i -D mssql @testcontainers/mssqlserver   # the second is only needed without db.url
```

Microsoft's `mcr.microsoft.com/mssql/server` image only starts once its license is accepted, and slicetest doesn't accept it for you: read the [Microsoft SQL Server EULA](https://go.microsoft.com/fwlink/?linkid=857698) and set `acceptEula: true` to start the container. With `db.url` (or `SLICETEST_DATABASE_URL`) slicetest starts no container and the key isn't needed. `slicetest init` sets `db.engine: mssql` for a compose service on that image, EF Core's SQL Server provider, `mssql-jdbc`, `pymssql`, `mssql-django` or Laravel's `DB_CONNECTION=sqlsrv`, and writes `acceptEula: true` only when your compose file already sets `ACCEPT_EULA=Y`. Each framework gets its own connection: `DB_CONNECTION=sqlsrv` for Laravel (with `DB_TRUST_SERVER_CERTIFICATE`, which `config/database.php` reads once you uncomment `trust_server_certificate`), an `mssql+pymssql://` or `mssql+pyodbc://` `DATABASE_URL` for SQLAlchemy, and mssql-django for Django, through ODBC Driver 18.

```ts
slicetest({
  app: { command: "dotnet run", env: { PORT: "{{app.port}}", ConnectionStrings__Default: "{{db.adoNet}}" } },
  db: { engine: "mssql", acceptEula: true, migrate: { sql: "schema.sql" } },
});
```

The URL names the database in its query, as Go's go-mssqldb and Atlas read it: `sqlserver://sa:password@127.0.0.1:1433?database=app` (no database means `master`; `?encrypt=true` turns TLS on, which slicetest's own connection leaves off). Most apps take another form: `{{db.adoNet}}` is `Server=host,port;Database=…;User Id=…;Password=…;TrustServerCertificate=True` for .NET and the `mssql` package, and `{{db.jdbcUrl}}` is `jdbc:sqlserver://host:port;databaseName=…;trustServerCertificate=true` with `{{db.user}}` / `{{db.password}}` for Spring. A `db.url` must be a login that can create, back up and restore databases (`sysadmin`, or `dbcreator` with backup rights). Windows CI runs the SQL Server fixture and driver tests against a local SQL Server 2022 Express instance through this URL. See the [Oracle compatibility assessment](docs/oracle-assessment.md) for the decision on Oracle.

What differs from Postgres, and why:

- **Copies of the template.** SQL Server has no template databases (`CREATE DATABASE … AS COPY OF` is Azure SQL only). The migrated template is backed up once, with `BACKUP DATABASE … COPY_ONLY` into the server's default backup directory, and each worker's database is restored from that file: about 0.3 s per worker for a 34-table schema in the spike that chose it. The file is deleted with its template (SQL Server 2019 and later). Azure SQL Database, which can't back up to disk, isn't supported as `db.url`.
- **Resets.** `TRUNCATE` refuses any table a foreign key references, so tables are emptied with `DELETE`, children before parents, and an identity whose values were used is reseeded with `DBCC CHECKIDENT` so the next row gets its seed again. Tables in a foreign-key cycle are emptied with those constraints switched off and then switched back on as they were (checked, so they stay trusted, unless the schema left them untrusted); a key the schema keeps disabled stays disabled. The app's triggers are switched off while tables are emptied, as `TRUNCATE` skips them: an `AFTER DELETE` trigger can't write rows back, and a table with an `INSTEAD OF DELETE` one (a soft delete) is still emptied. As on Postgres, only tables that hold rows or used their identity are touched, a write another connection hasn't committed is waited for (also with `READ_COMMITTED_SNAPSHOT` on), and a table that references an emptied one is emptied too, even when listed in `db.keep`. `SEQUENCE` objects (EF Core's HiLo) aren't reset.
- **Rows** look like Postgres's: `bit` as `true`/`false`, `bigint` ids as numbers, `uniqueidentifier` in lower case, `datetime2` in UTC. A JavaScript `Date` you pass is sent as `datetime2`, to the millisecond (comparing it with a legacy `datetime` column can miss: that type keeps 1/300 s). `decimal` comes back as a number (the `mssql` driver has no exact form).
- **SQL you write** uses `@p1`, `@p2`, … in `db.query`, the `db.sql` tag and YAML `sql` steps, and `GO` lines split a migration or seed file into batches, as sqlcmd and EF Core's scripts do. `db.schemas` defaults to `["dbo"]`. `db.readOnly` (and the read-only `sql` of `slicetest mcp`) has no read-only transaction to rely on: SQL Server plans the statement with `SHOWPLAN_XML`, which runs nothing, and slicetest runs it, in a transaction it rolls back, only if the plan is one `SELECT` that takes no number from a sequence (`NEXT VALUE FOR`, which a rollback doesn't give back).
- **Not available:** `db.queries` (SQL Server's TDS protocol isn't read), `db.server: local` and `db.neon`. Atlas migrations pass `{{db.url}}` in the form above, but Atlas reads SQL Server only in Atlas Pro and CI doesn't run that route.

CI runs the SQL Server scenarios on `mcr.microsoft.com/mssql/server:2025-latest` in Docker and on SQL Server **2022** and **2025** through `db.url`. Both tags are a single `linux/amd64` image: on Apple silicon the container needs x86-64 emulation, which CI doesn't cover; a server elsewhere through `db.url` avoids it. On a busy machine SQL Server sometimes stops with a fatal error while it starts; slicetest then starts a new container, up to three times, and says so.

### SQLite

Set `db: { engine: "sqlite" }`. There's nothing to install and no container: slicetest uses Node's built-in `node:sqlite`, creates the database files in a temporary directory, migrates a template once and gives each worker a copy (`VACUUM INTO`). Point the app at the file:

```ts
slicetest({
  app: { command: "python app.py", env: { PORT: "{{app.port}}", DATABASE_PATH: "{{db.path}}" } },
  db: { engine: "sqlite", migrate: { sql: "schema.sql" } },
});
```

`{{db.url}}` is `sqlite:////absolute/path.db` (four slashes: SQLAlchemy and dj-database-url read three as a relative path; on Windows `sqlite:///C:/path.db`) and `{{db.path}}` the plain path. The files are in WAL mode, so the app keeps its connection while slicetest resets tables between scenarios (`DELETE` plus resetting `AUTOINCREMENT` counters, foreign keys off for that moment only). slicetest's own connection doesn't wait for the disk on commit (`PRAGMA synchronous = OFF`): the database is thrown away after the run. Your app's connection keeps its own setting. `db.changes()`, `trace()` and every other helper work the same; SQLite has no boolean type, so booleans you insert are stored and read back as `1` / `0`. Migrations with `sql`, `command` or Atlas (`sqlite://` URLs). `db.url`, `db.image` and `SLICETEST_DATABASE_URL` don't apply. With the default `reuse`, the migrated template stays in the system temp directory between runs.

Works on macOS, Linux and Windows. Windows runners and laptops without a Linux container runtime use [PostgreSQL installed on the machine](#without-docker-postgresql-installed-on-the-machine) (the Windows CI job runs that way, with `SLICETEST_DB_SERVER=local`) or `SLICETEST_DATABASE_URL`. On Windows the app's process tree is stopped with `taskkill /T`, and `app.command` / `db.migrate.command` run through `cmd.exe`. Vitest ends its workers there without letting them run any cleanup, so each worker that starts an app, a service or one of the `containers` also starts a small `node` process that stops what the worker left behind once the worker is gone, and removes its containers with `docker rm -f` (or `podman rm -f`). On macOS and Linux that covers a worker killed with `SIGKILL`, and containers when Ryuk is off (as with Podman).

## Configure

```ts
// vitest.config.ts
import { defineConfig } from "vitest/config";
import { slicetest } from "slicetest/vitest";

export default defineConfig({
  plugins: [
    slicetest({
      app: {
        command: "python server.py", // any language
        env: {
          PORT: "{{app.port}}",
          DATABASE_URL: "{{db.url}}",
          SLACK_WEBHOOK_URL: "{{stub.slack}}/hook",
        },
        ready: { path: "/health" }, // or { log: "listening" }
      },
      db: {
        migrate: { atlas: { dir: "file://migrations" } }, // or { sql: "schema.sql" } / { command: "npm run migrate" }
        seed: "seed.sql", // re-applied after every reset
      },
      stubs: ["slack"],
    }),
  ],
  test: { include: ["scenarios/**/*.test.ts"] },
});
```

### How a run works

1. **Once per run.** slicetest starts `postgres:19-alpine` (or [the installed PostgreSQL](#without-docker-postgresql-installed-on-the-machine) when there is no container runtime) and migrates a template database. Locally, the container is kept running and the migrated template is cached by the contents of your migrations, so the next run with unchanged migrations skips both steps (see `db.reuse`).
2. **Once per worker.** It clones the template into the worker's own database.
3. **Once per test file.** It starts the stub servers, your `services` and your app.
4. **Before each scenario.** It empties every table except migration bookkeeping tables (`atlas_schema_revisions`, `_prisma_migrations`, `alembic_version`, `django_migrations`, …), the rows Django's `migrate` writes itself (`django_content_type`, `auth_permission`, `django_site`) and extension-owned tables such as PostGIS's `spatial_ref_sys` (only the tables that hold rows or used their ids are truncated), re-runs the seed, and clears the stubs, cookies and request history. If the app or a service crashed in the previous scenario, or has `restart: scenario`, it is stopped before the reset and started after it.
5. **After each scenario.** The scenario fails if the app or a service crashed (a process that stopped serving connections on its port is given up to 3 s to report its exit, so a slow machine doesn't blame the crash on the next scenario), the app called a stub route you didn't register, or (with `openapi`) any traffic didn't match the spec. With `idle`, it waits for the app's background work to finish before those checks.

Database names are unique per run, so several projects or CI jobs can share one Postgres server via `db.url`.

### What is reset between scenarios, and what isn't

| Reset before every scenario | Kept, unless you configure otherwise |
|---|---|
| Database rows (and the seed is re-applied), stubs, recordings, mail, the auth issuer, cookies and request history, containers that have a `reset` command | The app and `services` processes, so **anything the app holds in memory (caches, singletons, timers) and any background work in flight**; containers without `reset`; files, other stores and processes the app uses |

So "the database is reset" does not mean every scenario starts from an identical app: an app that caches a query result serves it after the table was emptied, and a write scheduled by one scenario can land in the next. Three settings deal with that, on `app` and on each of `services`:

```yaml
app:
  restart: scenario                 # stop the process before the reset, start it after
  reset: { path: /__test/reset }    # or: an endpoint that makes the app drop its caches and timers
  idle:  { path: /__test/idle }     # and/or: an endpoint that answers 2xx once no background work is left
```

`reset` and `idle` are requests slicetest sends to the app itself, so the app has to serve them: register those endpoints only in test configuration, never in production, since `reset` is an unauthenticated call that wipes state. `restart` costs a process start per scenario, which counts toward the test timeout, and the first scenario of a file restarts the app started moments before.

Which one covers what, the order of everything that happens around a scenario, and what stays your job (files, workers, queues) is in [State between scenarios, and running in parallel](docs/state-isolation.md).

### When a scenario fails

slicetest prints what happened during that scenario, next to Vitest's own error:

```
--- slicetest ---
stub calls with no matching route:
  mail: POST /send
    closest route POST /send: json.to: expected "a@example.com", got "b@example.com"
    registered on mail: POST /send + json conditions

requests to the app:
  POST /signup → 500 (14ms)  {"error":"internal"}

database changes during this scenario:
  users: 1 inserted
    + {"id":1,"email":"a@example.com","verified":false}
  audit_log: 1 updated
    ~ id=7  status: "pending" → "failed"

app output during this scenario:
TypeError: Cannot read properties of undefined (reading 'email')
-----------------
```

For a call no route answered, slicetest names the route it came closest to and the first thing that differed: the method, a path off by a trailing slash, letter case or a base-URL prefix (`/api/v1/charges` against `/v1/charges`), a missing header, or the JSON field and value (`json.items.0.sku: expected "a", got "b"`), the GraphQL operation or variables, or a `once()` route that was already used. Only this scenario's app output is shown. The database section is a diff against the state right after the reset and seed. Requests that never got a response (for example because the app crashed) appear as `failed`.

### Secrets in output: `redact`

Output travels: into CI logs, pull request annotations, a coding agent's context, a committed file. Credentials in it are shown as `[redacted]` in the failure output and assertion messages, the GitHub Actions annotations and summary, `trace()`, sequence diagrams, `session` and MCP reports, and recordings. Scenarios still compare the real values; when two hidden values differ, the diff says `[redacted: actual]` and `[redacted: expected]`.

Hidden by default: values under credential names (`password`, `token`, `access_token`, `client_secret`, `api_key`, `private_key`, signatures, …) in JSON, forms, queries, rows and log lines; the `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key` and `x-auth-token` headers; and, wherever they appear, JWTs, `Bearer` / `Basic` credentials and the password in a URL. Add what only your app knows about:

```yaml
redact:
  keys: [ssn, card_number]         # JSON, form, query and column names
  headers: [x-internal-key]
  columns: [users.email, "*.ssn"]  # database columns; *. for every table
  patterns: ['sk_live_\w+']       # regular expressions, hidden anywhere
  # defaults: false                # only what is listed above
# redact: false                    # show everything
```

It works by name and shape, so it is a safety net, not a guarantee: [what it misses](docs/guarantees.md#redaction).

## API

Every scenario receives `{ http, db, stub, app, service }`.

### `http` — talk to the app

```ts
const res = await http.post("/polls", { title: "x" });   // objects are sent as JSON
res.status; res.headers; res.text; res.json; res.durationMs;

await http.get("/polls", { query: { page: 2 }, headers: { accept: "text/html" } });
await http.post("/login", http.form({ user: "a", pass: "b" }));  // urlencoded; FormData, Blob and bytes also work
await http.post("/orders", http.form({ items: [{ sku: "a" }], tags: ["x", "y"] })); // items[0][sku]=a&tags=x&tags=y
await http.get("/old-path", { follow: true });                    // redirects are NOT followed by default
await http.submit(await http.get("/signup"), { button: "Sign up", fields: { email: "a@b.test" } }); // a form, as a browser sends it
await http.graphql("query Poll($id: ID!) { poll(id: $id) { title } }", { id: 1 });  // POST /graphql ({ path } for another)

const admin = http.with({ headers: { authorization: `Bearer ${token}` } }); // shares cookies with http
http.cookies.get("session");                                     // cookies persist within a scenario, until their Max-Age / Expires
```

Requests may only go to the app under test; absolute URLs to other hosts are rejected. Defaults for every request can be set with `http: { headers, timeout }` in the plugin config. With `timeout` (ms), a request the app doesn't answer in time fails with its method and path instead of the whole test timing out, and a refused or dropped connection says the app isn't listening or closed it. A list in `query` repeats the parameter (`{ tag: ["a", "b"] }` → `?tag=a&tag=b`). With `follow`, cookies set by each redirect are kept (a login answering `302` with `Set-Cookie`), a `303` turns the request into a `GET` and a `301`/`302` does so for a `POST` only (as fetch and browsers do; a `PUT` or `DELETE` is repeated with its body), `307`/`308` repeat it, and a redirect to another host is returned instead of followed. Cookies follow their `Path` as in browsers.

#### Forms: `http.submit()`

`http.submit(page, opts)` sends a form of a page the app returned, the way a browser with JavaScript off does: every field with its value, the hidden ones included, plus the button that was pressed. So the test doesn't need to know about CSRF tokens (Django, Rails, Laravel) or the action ids and bound arguments of **Next.js server actions** — they are hidden inputs, sent along like a browser sends them.

```ts
const page = await http.get(`/q/${q.id}`);                    // a Next.js page with <button formAction={vote.bind(null, id, "a")}>
const res = await http.submit(page, { button: "Dogs", follow: true });
expect(res.text).toContain("Your choice");

await http.submit(await http.get("/settings"), {
  form: "profile",                                            // by id, name or position, when the page has several
  fields: { name: "Ada", newsletter: true, tags: ["a", "b"] }, // checkboxes and radios by true / false / value
});
```

File inputs take a `File` (`fields: { avatar: new File([bytes], "me.png", { type: "image/png" }) }`, YAML `{ file: me.png }` relative to the scenario), and one left alone is sent as the empty file a browser sends; the form must be `multipart/form-data`. An image button (`<input type="image">`) sends its click position.

`button` matches a submit button's text, `value`, `name` or `id`, and picks its form; its `formaction` / `formmethod` / `formenctype` apply. `fields` replace what the page had and must name existing fields, so a typo fails. A select, radio or checkbox value must be one the page offers (a select option by its value or its label), as a browser can't send anything else; to send what the page doesn't offer, use a plain request with `http.form()`. Line breaks go out as CRLF, as browsers send them. When nothing matches, the error lists the page's forms and their buttons. In YAML, `submit:` uses the page the previous step requested.

### `db` — arrange and inspect the real database

```ts
await db.insert("users", [{ name: "a" }, { name: "b" }]);          // returns the stored rows
const user = await db.one("users", { email: "a@example.com" });    // throws unless exactly one row
await db.rows("votes", { poll_id: [1, 2], deleted_at: null }, { orderBy: "-id", limit: 10 });
await db.count("votes", { choice: "a" });
await db.sql`SELECT * FROM users WHERE id = ${user.id}`;          // values become bind parameters
await db.query("UPDATE users SET name = $1", ["b"]);
await db.readOnly("SELECT count(*) FROM votes");                   // one statement, in a transaction that can't write
```

In `where`, `null` means `IS NULL` and an array means `IN (...)`.

#### `db.make()` — rows from the schema, not from fixtures

Give only the columns the scenario is about. slicetest reads the table's definition and fills in the rest: a value of each required column's type, the first allowed value for enums and `CHECK (status IN (...))`, and a parent row for every required foreign key, made the same way.

```ts
const order = await db.make("orders", { status: "paid" });   // also creates the customer and the product it references
await db.makeMany("votes", 3, { poll_id: order.poll_id });
await db.makeMany("users", 2, (i) => ({ name: `user ${i}` }));
```

Generated values are numbered per scenario (`title-1`, `orders-2@example.test`, UUIDs, dates from 2026-01-01), so they are unique and identical on every run, which keeps `trace()` snapshots stable. Works the same on Postgres, MySQL and SQLite. When a column needs a value slicetest can't guess (a custom type, a check it can't satisfy), the error names the column to pass.

#### `db.changes()` — assert on everything the app wrote

Instead of guessing which tables to query, ask for the diff. Rows are matched by primary key, so updates show which columns changed:

```ts
await db.insert("users", { email: "a@example.com" });
await db.checkpoint();                                   // ignore what the test itself arranged

await http.post("/users/1/verify");

expect(await db.changes()).toEqual({
  users: { inserted: [], deleted: [], updated: [expect.objectContaining({ changed: ["verified"] })] },
  audit_log: { inserted: [expect.objectContaining({ action: "verify" })], updated: [], deleted: [] },
});
```

`toEqual` fails if the app wrote to a table you didn't list, which catches unexpected side effects. Values the app sets on every write would make that brittle, so leave them out: `db.changes({ ignore: ["updated_at", "orders.synced_at", "sessions.*"] })` drops a column in every table, a column in one table, or a whole table, and an update that only touched ignored columns isn't reported. `db: { ignoreChanges: [...] }` in the config does the same for every `changes()`, YAML `changes` step (which also takes `ignore:`), `trace()` snapshot and failure output. Each entry in `updated` has `key`, `before`, `after` and `changed`. Tables without a primary key report an update as one deleted row plus one inserted row. `bigint` columns (bigserial ids, `count(*)`) come back as numbers when they fit safely.

#### `db.queries()` — the SQL the app ran, from any language

With `db: { queries: true }`, the app's `{{db.url}}` points at a proxy that reads the Postgres or MySQL wire protocol and records every statement the app runs. Nothing changes in the app, and it works the same for an ORM in Node, Python, Ruby, Go or Java. So you can pin down N+1 queries and query counts at the HTTP boundary:

```ts
const queries = await db.queries(() => http.get("/posts"));   // only what ran during the request
expect(queries.repeated()).toEqual([]);                         // no statement shape ran 3+ times
expect(queries.withoutTransactions()).toHaveLength(2);          // ignore BEGIN / COMMIT that some drivers add
```

`repeated(min = 3)` and `shapes()` group statements by shape, with literals and parameters replaced by `?`. `db.queries()` without a function returns the whole scenario so far. The test's own `db` calls aren't included. When a scenario fails, the output lists the SQL the app ran, most frequent first, so an N+1 stands out:

```
SQL the app ran during this scenario (21 statements, most frequent first):
  ×20 SELECT * FROM authors WHERE id = ?
  SELECT * FROM posts ORDER BY id
```

YAML: `expect: { queries: 3 }` on a `request` step fails if the request ran more than 3 statements (not counting transaction control). Connections that switch to TLS are forwarded but not read. SQLite apps open the file directly, so this isn't available for them.

### `stub(name)` — fake the services the app calls

```ts
stub("github").on("GET", "/repos/:owner/:repo").reply((call) => ({ body: { name: call.params.repo } }));

stub("stripe")
  .on("POST", "/v1/charges", {
    query: { expand: "customer" },
    headers: { authorization: /^Bearer / },
    json: { amount: expect.any(Number) },   // subset match; asymmetric matchers and RegExps work anywhere
  })
  .reply(200, { id: "ch_1" });

stub("slack").on("POST", "/hook").once().reply(500);          // first call fails, then falls through…
stub("slack").on("POST", "/hook").reply(200);                 // …to this route: test your retry logic
stub("pay").on("GET", "/status").replySequence([{ status: 503 }, { status: 200 }]);
stub("pay").on("POST", "/charge").delay(5_000).reply(200);    // exercise the app's timeouts
stub("pay").on("POST", "/charge").networkError();             // drop the connection

stub("stripe").on("POST", "/v1/payment_intents", { form: { amount: 2000, metadata: { order: "7" } } }).reply(200, { id: "pi_1" }); // form-encoded bodies
stub("slack").on("POST", "/hook").optional().reply(200);      // may go uncalled, even with strictStubs
stub("slack").calls("POST", "/hook");                         // recorded calls: method, path, params, query, headers, body, json
```

Form-encoded bodies (Stripe, Twilio, OAuth token requests) are parsed into `call.form`, with bracket keys nested the way those providers read them: `metadata[order]=7&items[0][price]=p_1` is `{ metadata: { order: "7" }, items: [{ price: "p_1" }] }`. `form` conditions match a subset of it, and numbers and booleans compare with the strings sent. `multipart/form-data` bodies are read the same way, with each file as `{ filename, type, size, text }` (`text` for text, JSON, XML and CSV files), so `form: { avatar: { filename: "a.png", type: "image/png" } }` checks an upload the app passed on.

Later routes win. `path` may also be a RegExp, and `method` may be `*`. A `*` segment matches the rest of the path, slashes included, as in Express (`/bucket/*` for `PUT /bucket/photos/2026/a.png`, `/v1/*/items`), and the part it matched is `call.params["*"]`. A path with a space or non-ASCII characters (`/検索/:word`) matches what the app sends percent-encoded. A query written into the path (`on("GET", "/search?q=tea")`, also in `calls()`, `toHaveReceived()` and YAML stubs) is a condition on those parameters, like `query: { q: "tea" }`; other parameters may come along. A list matches a repeated parameter's values in order: `query: { ids: ["1", "2"] }` for `?ids=1&ids=2`. Unanswered calls get a `501` and fail the scenario, with the closest route and why it didn't match (`stub.explain(call)`).

### OpenAPI contracts — for your app and for the services you stub

Point slicetest at OpenAPI 3.0 / 3.1 files and every scenario doubles as a contract test, with no extra assertions:

```ts
slicetest({
  openapi: "openapi.yaml",                                       // your app's spec
  stubs: ["slack", { name: "stripe", openapi: "specs/stripe.yaml" }], // a provider's spec
  // ...
});
```

- **Your app's responses** must be documented (path, method, status) and match the schema, and the headers the spec lists for a response must be sent when marked `required` and fit their schema (`X-Rate-Limit` as an integer, a `pattern`). `Content-Type`, `Accept` and `Authorization` are left to the content check.
- **The app's requests to a stub** must match the provider's spec: required query parameters and header parameters, query values against their schema (`?limit=abc` for an integer, a value outside an `enum`), content type and request body. Spec paths are matched with or without the server's base path (`/v1`).
- **Your stubs' replies** must be something the provider's spec says the real service sends. A stub that returns `200 { ok: true }` where the provider documents `202 { messageId }` makes tests pass against an API that doesn't exist; slicetest fails the scenario instead. A provider that differs from its own spec isn't caught.

```
slicetest: traffic doesn't match the OpenAPI spec:
  app: GET /users/{id} → 200: /id must be integer
  app → mail: POST /mail/send request: body must have required property 'subject'
  stub mail reply (the real service wouldn't answer this way): POST /mail/send responded 200, which specs/mail.yaml doesn't document (documented: 202)
```

These checks compare traffic with a spec; they don't prove behavior. For each one, what it catches and what it can't (a right-shaped but wrong value, request headers, a spec that has drifted from the service, …) is in [What the checks guarantee](docs/guarantees.md).

At the end of the run, each stub with a spec reports which of the provider's operations the app called across all scenarios: its footprint on that API, for planning an upgrade or a switch of provider. Operations the provider marks `deprecated` are flagged, and on GitHub Actions they become a warning annotation and the list goes to the job summary:

```
slicetest: the app used 3 of 587 operations of stripe (specs/stripe.yaml), 1 deprecated
  POST /v1/charges           ⚠ deprecated
  POST /v1/payment_intents
  GET /v1/customers/{customer}
```

#### `autoReply`: stubs generated from the provider's spec

Add `autoReply: true` to a stub with a spec, and calls that no route matches are answered with the provider's documented example, or with values built from the schema (formats such as `email` and `date-time`, enums, `minimum`, `allOf` are respected). Register routes only for what a scenario cares about; a registered route always wins.

```ts
stubs: [{ name: "stripe", openapi: "specs/stripe.yaml", autoReply: true }],
```

Calls answered this way have `call.fallback === true`. Paths that aren't in the spec still get a 501 and fail the scenario.

At the end of the run, slicetest prints which documented responses your scenarios actually produced, merged across workers and across TypeScript and YAML scenarios:

```
slicetest: OpenAPI coverage (openapi.yaml): 8/9 documented responses (89%)
  GET    /health            200 ✓
  POST   /polls             201 ✓  400 ✓  502 ✓
  GET    /polls/{id}        200 ✓  404 ✗
  POST   /polls/{id}/votes  204 ✓  400 ✓  404 ✓
```

To fail a full run below a threshold, use `openapi: { spec: "openapi.yaml", minCoverage: 100 }`. The check uses the coverage ratio before rounding, including 0% when no documented responses were produced. With `fromApp`, a full run with a positive threshold also fails if it cannot collect the spec. A run filtered by file, `-t`, `--tag` or a shard reports available coverage as partial, is exempt from the threshold, and preserves the last full run’s data for `gen --uncovered`.

The example apps in `examples/` run every scenario against `examples/openapi.yaml` with `minCoverage: 100`, and their Slack calls against `examples/slack.openapi.yaml`.

#### Streaming replies: `sse()`

LLM APIs stream their answers as Server-Sent Events. `sse(events)` makes such a reply, each event as `[event, data]` or `{ event, data, id }`, data that isn't a string as JSON:

```ts
import { sse } from "slicetest";

stub("anthropic").on("POST", "/v1/messages").reply(sse([
  ["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: "claude-sonnet-4-6", usage: { input_tokens: 5, output_tokens: 1 } } }],
  ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
  ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } }],
  ["content_block_stop", { type: "content_block_stop", index: 0 }],
  ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }],
  ["message_stop", { type: "message_stop" }],
]));
```

In YAML, `reply: { sse: [{ event: message_start, data: { ... } }, ...] }` instead of `body`.

#### GraphQL: stubs that answer an operation

GraphQL APIs (GitHub, Shopify, Linear, Contentful, your own) take every call at one path, so `on("POST", "/graphql")` can't tell them apart. `stub.graphql()` matches the operation instead, whatever the path, for POSTs with `{ query, variables, operationName }` and GETs with those as query parameters. Without `operationName`, the name in the document counts (`query Viewer { ... }`):

```ts
stub("github").graphql("Viewer").data({ viewer: { login: "octocat" } });
stub("github").graphql("CreateIssue", { variables: { title: "Bug" } }).data((call) => ({ createIssue: { issue: { number: 1, title: call.graphql.variables.title } } }));
stub("github").graphql("CreateIssue").once().errors(["rate limited"]);   // { errors: [{ message }] } with status 200, as servers do

expect(stub("github")).toHaveReceivedGraphQL("CreateIssue", { title: "Bug" });   // variables as a subset
expect(await http.graphql(REPORT_BUG, { title: "Bug" })).toHaveGraphQLData({ reportBug: { number: 1 } });
```

`toHaveGraphQLData()` fails on a response with `errors` and prints them, which `toHaveStatus(200)` can't, since GraphQL servers report errors with 200. Unanswered operations fail the scenario named as `GraphQL mutation CreateIssue`. `call.graphql` holds `{ operation, type, query, variables }` for every GraphQL call a stub receives.

In YAML, a stub step takes `graphql: CreateIssue` instead of `on`, `when: { variables }`, and `reply: { data, errors }`; a request takes `graphql: { query, variables }` instead of `json` and fails on `errors` unless `expect.json` names them; a received step takes `graphql:` instead of `call`.

#### Chaos: faults the app must survive

`chaos()` makes a stub misbehave for the rest of the scenario, to test retries, timeouts and fallbacks against the app's real HTTP client:

```ts
stub("payments").on("POST", "/charges").once().reply(201, { id: "ch_1" });
stub("payments").chaos({ failFirst: 2, statuses: [503] });   // 503, 503, then the real answer
await http.post("/orders", { ... });
expect(stub("payments")).toHaveReceivedTimes(3, "POST", "/charges");

stub("search").chaos({ errorRate: 0.3, networkErrorRate: 0.1, latency: [50, 300] });
```

Faulted calls don't use up `once()` / `times()` routes, so a retry gets the answer you registered. 429 and 503 come with `Retry-After: 1`. Random faults are drawn from a seeded generator: a failing scenario prints `chaos on search: …; 4 of 12 calls faulted. Replay with SLICETEST_CHAOS_SEED=1840211`, and running with that variable gives the same faults. `stub.faults()` lists the calls that faulted. YAML: `- chaos: payments` with `failFirst`, `errorRate`, `statuses`, `networkErrorRate`, `latency` and `seed`.

### gRPC: stubs, the app's own gRPC API, and `.proto` contracts

Give a stub the provider's `.proto` files and it is a gRPC server instead of an HTTP one; give the top-level `grpc` your app's own, and scenarios call the app over gRPC. Every message either way is checked against the files.

```ts
slicetest({
  app: { command: "python app.py", env: { GRPC_PORT: "{{app.grpcPort}}", BILLING_ADDR: "{{stub.billing}}" } },
  stubs: [{ name: "billing", grpc: { proto: "protos/billing/v1/billing.proto", include: ["protos"] } }],
  grpc: { proto: "protos/orders/v1/orders.proto", separatePort: true, minCoverage: 100 },   // the app's own API
});
```

`{{stub.billing}}` is `127.0.0.1:<port>`, the form gRPC clients take (`grpc.insecure_channel(...)`, `grpc.NewClient(...)`). `include` lists the import roots (`import "billing/v1/types.proto"`; the well-known `google/protobuf/*.proto` are built in). The app serves its gRPC API on `{{app.port}}`, or with `separatePort: true` on `{{app.grpcPort}}` next to an HTTP port (`GRPC_PORT` is set to it when `app.env` isn't given). On the app's port, `app.ready` defaults to `{ grpc: true }`: ready once the port completes an HTTP/2 handshake.

```ts
import { scenario } from "slicetest";

scenario("an order charges billing", async ({ grpc, stub, db }) => {
  stub("billing").grpc("billing.v1.Billing/Charge", { json: { customer_id: "c1" }, metadata: { authorization: /^Bearer / } })
    .reply((call) => ({ id: `ch_${call.json.customerId}`, status: "SUCCEEDED" }));
  stub("billing").grpc("billing.v1.Billing/WatchCharge").stream([{ status: "PENDING" }, { status: "SUCCEEDED" }], { interval: 10 });
  stub("billing").grpc("billing.v1.Billing/Refund").once().fail("NOT_FOUND", "no such charge");

  const res = await grpc.call("orders.v1.Orders/PlaceOrder", { customer_id: "c1", amount: 1200 }, { metadata: { "x-tenant": "t1" }, timeout: 5000 });
  expect(res).toHaveGrpcStatus("OK");                        // a failure shows the status message
  expect(res.message).toMatchObject({ status: "PAID", chargeId: "ch_c1" });
  expect(stub("billing")).toHaveReceived("billing.v1.Billing/Charge", { json: { total: { amount: 1200 } } });
  expect(stub("billing")).toHaveReceivedTimes(1, "billing.v1.Billing/Charge");
});
```

- **Messages are JSON**, in the proto3 JSON mapping: `call.json`, `res.message` and `res.messages` (a stream) have lowerCamelCase names, enums by name, `Timestamp` as an RFC 3339 string. What you write (a reply, `grpc.call()`'s message, a condition) may use the `.proto`'s own field names or the JSON ones, enum names or numbers, and 64-bit integers as numbers or strings. A condition is a subset match, with asymmetric matchers and RegExps anywhere, like `json` on an HTTP route.
- **Answers:** `reply(message | fn, { metadata, trailers })`, `stream(messages, { interval, fail })` for a server-streaming method, `fail(status, message?)`, `answer(fn)` to decide per call, `replySequence([...])`, `networkError()`; `once()`, `times(n)`, `delay(ms)` and `optional()` as on HTTP routes. A client-streaming method gets its messages in `call.grpc.messages`. `grpc.call()` resolves with whatever status came back (`status`, `code`, `statusMessage`, `message`, `messages`, `metadata`, `trailers`, `durationMs`): a `NOT_FOUND` is a response to check, not an exception.
- **`.proto` checks.** A method that isn't in the files, a field the message doesn't have, a wrong type or an unknown enum value fails where it is written: `stub("billing").grpc(billing.v1.Billing/Charge): the answer doesn't match billing.v1.Payment: status: "DONE" isn't a value of billing.v1.ChargeStatus (…)`. What the app sends (its replies, its calls to stubs) is read on the wire, so an app built from a different `.proto` shows up: `app: gRPC orders.v1.Orders/PlaceOrder: amount: sent as length-delimited, but int64 is varint`. A call no route answers gets `UNIMPLEMENTED` and fails the scenario with the closest route and the first field that differs (`closest route gRPC billing.v1.Billing/Charge: json.total.amount: expected 1200, got 1000`), or the closest method when the name is wrong. What these checks can't see (statuses, missing fields, metadata) is in [What the checks guarantee](docs/guarantees.md#grpc-proto-files).
- **Chaos** on a gRPC stub takes gRPC statuses: `stub("billing").chaos({ failFirst: 1, statuses: ["UNAVAILABLE"] })`; the default is `UNAVAILABLE`, `INTERNAL` and `UNKNOWN`. `autoReply: true` answers methods no route covers with an empty message (every field at its default).
- **Hosts and TLS.** A stub with `hosts: [ledger.internal]` answers a gRPC client that dials `ledger.internal:443` over TLS through the proxy settings, with a certificate from the run's authority; the C-core clients (Python's `grpcio`, Ruby, PHP, C++) read it from `GRPC_DEFAULT_SSL_ROOTS_FILE_PATH`, which is set with the others. Checked with Python's `grpcio`; a client that ignores `https_proxy` goes to the real host.
- **Recording.** `upstream: "https://billing.example.com"` (or `http://host:port`) on a gRPC stub records and replays as for HTTP: `SLICETEST_RECORD=billing` forwards unanswered calls with their metadata and keeps the status, its message, the reply messages and response metadata in `recordings/billing.yaml`.
- **Coverage.** The run ends with which methods of the app's service answered a `grpc.call()` and with which statuses. A full run below `grpc.minCoverage` fails, including at 0% if no methods answered. The check uses the ratio before rounding. A full run with a positive threshold also fails if its coverage cannot be calculated. For each gRPC stub, the report lists the provider methods the app called and flags deprecated ones.

```
slicetest: gRPC coverage (protos/orders/v1/orders.proto): 2/4 methods (50%)
  orders.v1.Orders/PlaceOrder   ✓ OK, UNAVAILABLE
  orders.v1.Orders/GetOrder     ✓ NOT_FOUND
  orders.v1.Orders/TrackOrder   ✗
  orders.v1.Orders/CancelOrder  ✗
```

The failure output lists the gRPC calls to the app (`orders.v1.Orders/PlaceOrder → UNAVAILABLE "billing: …" (12ms)`) and each stub call with its status and message, `trace()` has a `grpc` list and the stub calls as `gRPC <method>` with `grpcStatus`, and `--diagrams` draws both. In YAML, a stub step takes `grpc:` instead of `on`, with `reply: { message }` (or `stream`, `metadata`, `trailers`), `fail: UNAVAILABLE` or `fail: { status, message }`; a `grpc:` step calls the app; a received step takes `grpc:` instead of `call` (see [YAML scenarios](#yaml-scenarios)). `protobufjs` (7.6.5 or later; 8.6.6 or later in 8.x) is an optional peer dependency, needed only when a config has `grpc`: `npm i -D protobufjs`.

### Hard-coded hosts: `hosts`

Stubs normally take over by giving the app their URL (`{{stub.github}}`) instead of the real one. When the URL is written in the code (`https://api.github.com`), or built into a framework (Spring Security's GitHub login), give the stub the hosts instead:

```yaml
stubs:
  - name: github
    hosts: [github.com]       # OAuth authorize and token endpoints
  - name: github-api
    hosts: [api.github.com]
```

The app is then started with `HTTPS_PROXY` / `HTTP_PROXY` pointing at slicetest and a certificate authority made for the run in the trust settings each runtime reads: `NODE_USE_ENV_PROXY` and `NODE_EXTRA_CA_CERTS` for Node (22.21+ / 24.5+), `SSL_CERT_FILE` / `REQUESTS_CA_BUNDLE` for Python, Ruby, Go and curl, and proxy and trust-store system properties in `JAVA_TOOL_OPTIONS` for the JVM (`HttpURLConnection`, `java.net.http.HttpClient`, Spring's `RestClient` and `RestTemplate`). Calls to those hosts reach the stub with their path and `Host` header, over HTTPS or HTTP; calls to other hosts go to the real ones, through the proxy slicetest's own environment names (`HTTPS_PROXY`, `NO_PROXY`, or [`network`](docs/corporate-network.md)), and are listed in the failure output. The trust files also hold the CAs the machine already trusted (the files in `NODE_EXTRA_CA_CERTS` and `SSL_CERT_FILE`, the OS store, the JVM's trust store, `network.ca`), so a company proxy that inspects TLS still verifies: see [Corporate networks](docs/corporate-network.md). Variables you set in `app.env` win over these, and `{{proxy.url}}`, `{{proxy.ca}}`, `{{proxy.bundle}}` and `{{proxy.truststore}}` are there for clients configured some other way.

`*.connpass.com` covers every subdomain (one stub for `findy.connpass.com`, `mercari.connpass.com`, …); the stub sees the `Host` header, so a reply can depend on it (`{{call.headers.host}}`, or `call.headers.host` in a reply function).

With `offline: true`, the app can only reach localhost and the stubs' hosts. A call anywhere else is refused and fails the scenario with the host's name, so a forgotten stub can't quietly reach a real service, and the first run tells you which hosts to add:

```
slicetest: offline: the app tried to reach api.lu.ma, which no stub answers. Add it to a stub's `hosts` (or remove `offline`).
```

Node apps also get a small preload (`NODE_OPTIONS=--require …`) that gives the proxy settings to `http.Agent`s that libraries make themselves (the Stripe SDK, many API clients), which `NODE_USE_ENV_PROXY` alone doesn't reach. A client in any language that ignores proxy settings altogether goes straight to the real host; `offline` can't stop what doesn't pass through it.

The proxy settings reach every process the app command starts. When that command is a build tool (`gradle bootRun`, `mvn spring-boot:run`, `go run`), its own downloads go through the proxy too, and `offline` refuses them; the failure says so when the host is a package registry. Download dependencies in `app.build` (`./gradlew bootJar`, `mvn package`, which `slicetest init` sets up for Spring Boot), or start a built artifact.

A redirect to an intercepted host is followed to its stub, as a browser would follow it to the real site. So a whole OAuth login runs in a scenario: the stub plays the provider's consent page and sends the browser back.

```yaml
setup:
  - stub: github
    on: GET /login/oauth/authorize
    reply: { status: 302, headers: { location: "{{call.query.redirect_uri}}?code=c1&state={{call.query.state}}" } }
  - stub: github
    on: POST /login/oauth/access_token
    reply: { body: { access_token: gho_test, token_type: bearer } }
  - stub: github-api
    on: GET /user
    reply: { body: { id: 1, login: octocat } }
scenarios:
  - name: log in with GitHub
    steps:
      - request: GET /oauth2/authorization/github
        follow: true                       # → github.com (stub) → back to the app's callback
      - request: GET /api/me
        expect: { json: { login: octocat } }
```

### Recording a real service

A stub can also answer from recordings of the real service, the way VCR or Polly do, except that it works for an app in any language because the stub is a server. Give it the real base URL:

```ts
stubs: [{ name: "github", upstream: "https://api.github.com" }],
```

Record once, with real credentials in the app's environment:

```sh
SLICETEST_RECORD=github npx vitest     # or SLICETEST_RECORD=1 for every stub with an upstream
```

Calls no route matches are forwarded to `upstream` (under its path prefix, headers included; through `HTTPS_PROXY` or `network.proxy` behind a [company proxy](docs/corporate-network.md)) and the answers are written to `recordings/github.yaml` (`recordings:` changes the path). Later runs replay them without touching the network. A request is identified by method, path, query and body (JSON key order doesn't matter); identical requests replay their recordings in the order they were made. Only `content-type`, `location`, `retry-after`, `link` and `etag` response headers are kept, and request headers are never stored, so tokens stay out of the file. Credentials sent in the query or the body (`api_key`, `key` in the query, `appid`, `access_token`, `client_secret`, `password`, signatures, …, and what [`redact`](#secrets-in-output-redact) lists) are stored as `[redacted]` and match any value on replay, so the test environment's dummy key replays what the real key recorded. Credentials in the replies are stored as `[redacted]` too (strings only, so a reply keeps its types): during the recording run the app gets the real ones, on replay it gets the placeholder. Other values are stored as sent, so review the file before committing it.

#### From a HAR file: `npx slicetest import`

No credentials at hand, or the call happens in a flow that's easier to click through? Save the network traffic as HAR (the browser's network panel: "Save all as HAR"; Charles, mitmproxy, Proxyman and Postman export it too) and import it:

```sh
npx slicetest import session.har                       # every stub with an upstream that the HAR has requests for
npx slicetest import session.har --stub stripe --upstream https://api.stripe.com
```

Requests under a stub's `upstream` become entries of its recordings file, in the same format and with the same filtering as recording: only the five response headers above, no request headers, the path relative to the upstream's. Preflights, aborted requests and binary responses are skipped, and the hosts it didn't import are listed. Entries already in the file aren't added twice.

A replay is the real service as it was when recorded. If the provider changes, the recording keeps passing: delete the file (or entries) and record again from time to time, and review the diff, or check the provider with a separate contract test. Credentials are replaced as when recording; other values are stored as sent.

Precedence is: registered route, then recording, then `autoReply`, then a 501 that says how to record the call. Replayed calls have `call.fallback === true`, and are checked against the provider's spec when the stub has one. To refresh recordings, delete the file (or the entries) and record again.

### Matchers

Registered automatically:

```ts
expect(res).toHaveStatus(201);                                   // failure shows the response body
expect(res).toHaveStatus("2xx");                                 // a class, or a list: [200, 204], ["2xx", 304]
expect(res).toRespondWithin(300);                                // a response-time budget, in ms
expect(res).toSetCookie("sid", { httpOnly: true, secure: true, sameSite: "Lax" }); // a cookie and its attributes
expect(res.events).toContainEqual({ event: "message_stop", data: {} }); // text/event-stream responses are parsed into events
expect(responses).toHaveStatuses({ 201: 1, 409: 9 });            // an array, e.g. from http.concurrently()
expect(stub("slack")).toHaveReceived("POST", "/hook", { json: { text: "hi" } });
expect(stub("slack")).toHaveReceivedTimes(1, "POST", "/hook");
expect(stub("mail")).not.toHaveReceived("POST", "/send");
expect(stub).toHaveReceivedInOrder([["stripe", "POST", "/v1/charges"], ["mail", "POST", "/send"]]); // across stubs, others may come between
expect(stub("github")).toHaveReceivedGraphQL("CreateIssue", { title: "Bug" });
expect(stub("billing")).toHaveReceived("billing.v1.Billing/Charge", { json: { amount: 1200 } }); // a gRPC stub: method, then { json, metadata }
expect(await grpc.call("orders.v1.Orders/GetOrder", { id: "o1" })).toHaveGrpcStatus("NOT_FOUND"); // failure shows the status message
expect(await http.graphql(QUERY)).toHaveGraphQLData({ poll: { title: "x" } }); // no errors, data as a subset
await expect(db).toHaveRow("polls", { title: "x" });             // at least one row
await expect(db).toHaveRow("votes", { poll_id: 1 }, 3);          // exactly three
expect(res).toMatchSchema("openapi.yaml#/components/schemas/Poll"); // a response's JSON, or any value; inline schemas too
```

Failure messages list the calls the stub actually received, or the first rows of the table. `toHaveReceivedInOrder` is called on the scenario's `stub` accessor and checks the order of calls across stubs ("charge, then send the receipt"), each entry `[stub, method, path, match?]`; on failure it marks which entry didn't follow and lists every call to those stubs in the order they came. `toMatchSchema` takes a JSON Schema object or a file with an optional pointer (relative to the working directory; JSON or YAML, OpenAPI 3.0 `nullable` understood, `$ref`s resolved within the file), and lists every mismatch by its JSON path: no OpenAPI setup is needed to check one response's shape.

### Services: workers and other processes

Real apps are rarely one process. Declare the others under `services` and slicetest starts them before the app (in order), watches them like the app, and restarts one that crashed — on the same port, so URLs handed to other processes stay valid:

```ts
slicetest({
  services: {
    pricing: { command: "go run ./cmd/pricing", ready: { path: "/health" } }, // another HTTP service
    worker: { command: "bundle exec sidekiq" },                                 // no port, no ready check
  },
  app: {
    command: "node server.js",
    env: { PORT: "{{app.port}}", DATABASE_URL: "{{db.url}}", PRICING_URL: "{{service.pricing}}" },
  },
});
```

Each service gets `PORT` = `{{service.<name>.port}}` and `DATABASE_URL` unless you pass `env`. A crash fails the scenario, and each service's output during the scenario is part of the failure output.

```ts
scenario("uploading an image queues a thumbnail job", async ({ http, db, service }) => {
  await http.post("/images", { url: "https://example.com/cat.png" });

  await service("worker").waitForLog(/thumbnail \d+ done/);   // this scenario's output only
  await expect(db).toHaveRow("images", { thumbnail_ready: true });
});
```

`waitForLog(pattern, timeout = 5000)` resolves with the matching line and also works on `app`. In YAML: `- log: thumbnail \d+ done` with `from: worker` and `within: <ms>`.

### Containers: Redis, search, S3 and other dependencies

Anything else the app talks to can run as a container next to the database. Each test file gets its own, and `reset` runs inside it before every scenario, like the database's `TRUNCATE`:

```ts
slicetest({
  containers: {
    cache: { image: "redis:8-alpine", port: 6379, reset: ["redis-cli", "FLUSHALL"] },
    s3: { image: "minio/minio", port: 9000, command: ["server", "/data"], env: { MINIO_ROOT_USER: "test", MINIO_ROOT_PASSWORD: "testtest" } },
  },
  app: { command: "node server.js", env: { REDIS_URL: "redis://{{container.cache}}", S3_ENDPOINT: "http://{{container.s3}}" } },
});
```

`{{container.<name>}}` is `host:port`; `.host` and `.port` are there too. The container is ready when its port accepts connections, or when it prints `ready: { log }`. In a scenario, `container("cache").exec(["redis-cli", "GET", "hits"])` runs a command inside it and returns its stdout.

### Races: many requests at once

Double bookings, lost updates and duplicate charges only show up when requests overlap. `http.concurrently(n, send)` prepares `n` requests and releases them together, against the real database, and `toHaveStatuses` checks how they were answered:

```ts
scenario("ten people booking the same seat: one gets it", async ({ http, db }) => {
  const responses = await http.concurrently(10, () => http.post("/bookings", { seat: 7 }));
  expect(responses).toHaveStatuses({ 201: 1, 409: 9 });
  await expect(db).toHaveRow("bookings", { seat: 7 }, 1);
});
```

`send` gets the request's index, for variations. When the counts are off, the failure shows one response per status. In YAML, `concurrency: 10` on a `request` step does the same, with `expect: { statuses: { 201: 1, 409: 9 } }`.

### Mail: catch what the app sends

`mail: true` starts an SMTP server for the app to send to (plain SMTP, no TLS, any username and password accepted). Point the app's mail settings at it, and read what arrived in the scenario, already decoded (encoded subjects, quoted-printable and base64 parts, multipart text and HTML):

```ts
slicetest({
  mail: true,
  app: { command: "node server.js", env: { SMTP_HOST: "{{mail.host}}", SMTP_PORT: "{{mail.port}}" } },
});

scenario("sign-up sends a confirmation link that works", async ({ http, mail }) => {
  await http.post("/signup", { json: { email: "alice@example.com" } });
  const message = await mail.waitFor({ to: "alice@example.com", subject: "Confirm" });
  expect((await http.get(message.links[0]!)).status).toBe(200);
});
```

`mail.messages(filter?)`, `mail.last(filter?)` and `mail.waitFor(filter?, { within })` take `{ to, from, subject, text, html }`: addresses match exactly, other strings as substrings, and RegExps test the value. Each message has `from`, `to` (the envelope, so Cc and Bcc too), `subject`, `text`, `html`, `headers`, `links` and `raw`. The mailbox is emptied before each scenario, what was sent shows up in the failure output and in `trace()`, and `{{mail.url}}` is `smtp://host:port` for libraries that take a URL. No container is involved, so it works the same for apps in any language and on Windows.

### Auth: a real OpenID issuer, tokens with any claims

Apps that verify JWTs are hard to test from the outside: you either disable verification in tests or copy a production token. With `auth: true`, slicetest runs an OpenID Connect issuer for the app, with a discovery document, a JWKS and RS256 keys made for the run, so the app verifies tokens exactly as it does in production. The scenario mints whatever user it needs.

```ts
slicetest({
  auth: { audience: "api://orders", claims: { tenant: "acme" } },   // or just `auth: true`
  app: { command: "...", env: { OIDC_ISSUER: "{{auth.issuer}}", JWKS_URL: "{{auth.jwks}}", OIDC_AUDIENCE: "{{auth.audience}}" } },
});

scenario("admins can delete orders", async ({ http, auth }) => {
  const res = await http.delete("/orders/1", { headers: auth.header({ sub: "alice", roles: ["admin"] }) });
  expect(res).toHaveStatus(204);
});

scenario("the app rejects tokens it must not trust", async ({ http, auth }) => {
  for (const opts of [{ expired: true }, { wrongKey: true }, { audience: "api://other" }, { issuer: "https://evil.example" }]) {
    expect(await http.get("/orders", { headers: auth.header({}, opts) })).toHaveStatus(401);
  }
});
```

`auth.token(claims, opts)` returns the JWT itself. Tokens get `iss`, `aud`, `sub: "user-1"`, `iat`, `nbf`, `exp` (1 hour, or `expiresIn`) and the configured `claims`, all overridable. `auth.rotate()` switches to a new signing key, to check that the app refetches the JWKS. Apps that fetch tokens themselves can use `POST {{auth.issuer}}/token` with the client-credentials grant: `sub` is the client id, and `scope` and `audience` are carried over. No dependencies: keys and signatures come from `node:crypto`.

For libraries that don't take an issuer URL: `{{auth.publicKey}}` is the signing key as a PEM public key, and `auth.jwks` the JWKS document, for a stub to serve at the provider's own URL (see [Clerk](#clerk)).

In YAML, `auth` on a `request` step sends `Authorization: Bearer` with those claims (`auth: true` for the defaults):

```yaml
- request: GET /me
  auth: { sub: alice, roles: [admin] }
  expect: { status: 200 }
```

### Webhooks: deliveries signed like the provider's

`http.webhook()` posts a payload the way the provider delivers it, signed with the secret the app is configured with, so the app's real verification code runs:

| `provider` | Sends |
|---|---|
| `stripe` | `Stripe-Signature: t=…,v1=…` |
| `github` | `X-Hub-Signature-256`, `X-GitHub-Event` (`event`) |
| `slack` | `X-Slack-Signature: v0=…`, `X-Slack-Request-Timestamp` |
| `shopify` | `X-Shopify-Hmac-Sha256`, `X-Shopify-Topic` (`event`) |
| `standard` | [Standard Webhooks](https://www.standardwebhooks.com/) (Svix, Resend, Clerk, …): `webhook-id`, `webhook-timestamp`, `webhook-signature` |
| `line` | LINE Messaging API: `X-Line-Signature` (base64, with the channel secret) |
| `paddle` | Paddle Billing: `Paddle-Signature: ts=…;h1=…` |
| `linear` | `Linear-Signature`, `Linear-Event` (`event`) |
| `gitlab` | `X-Gitlab-Token` (the secret token), `X-Gitlab-Event` (`event`, default `Push Hook`) |
| `zoom` | `x-zm-signature: v0=…`, `x-zm-request-timestamp` |
| `twilio` | `X-Twilio-Signature` over the URL and the sorted form parameters; objects are sent as a form. The URL is the app's address and the path, or `url` when the app validates against a public URL it's configured with |
| `twitch` | EventSub: `Twitch-Eventsub-Message-Signature`, `-Id`, `-Timestamp`, `-Type` (`event`, default `notification`) |
| `typeform` | `Typeform-Signature: sha256=…` (base64) |
| `notion` | `X-Notion-Signature: sha256=…` (the `verification_token` as `secret`) |
| `bitbucket` | Bitbucket Cloud: `X-Hub-Signature: sha256=…` |
| `intercom` | `X-Hub-Signature: sha1=…` (the app's `client_secret`) |

The signatures are checked against the providers' documented examples where they publish one. `typeform`, `notion`, `bitbucket` and `intercom` follow the algorithm in the provider's documentation (read on 2026-10-05); none of them publishes an example to compare with, so they are recomputed in the tests, not checked against an SDK.

```ts
const stripe = { provider: "stripe", secret: "whsec_test" } as const;   // the same secret as in app.env

await http.webhook("/webhooks/stripe", { type: "invoice.paid", data: { object: { id: "in_1" } } }, stripe);
await http.webhook("/webhooks/github", { action: "opened" }, { provider: "github", secret: "s", event: "pull_request" });

// Deliveries the app must refuse:
expect(await http.webhook("/webhooks/stripe", event, { ...stripe, invalidSignature: true })).toHaveStatus(400);
expect(await http.webhook("/webhooks/stripe", event, { ...stripe, stale: true })).toHaveStatus(400);   // signed 10 minutes ago
```

Objects are sent as JSON, `URLSearchParams` as a form (Slack slash commands), strings as they are. Other HMAC schemes: `provider: { header: "X-Signature", prefix: "sha256=", encoding: "hex" }`. `signWebhook(body, opts)` returns just the headers. In YAML, add `webhook: { provider, secret, event, stale, invalidSignature, url }` to a `request` step; its `json`, `form` or `body` is what gets signed.

### Asynchronous side effects

If the app does work in the background (a job queue, a fire-and-forget webhook), wait for the effect with Vitest's own helpers. slicetest doesn't need its own:

```ts
await vi.waitFor(() => expect(stub("mail")).toHaveReceived("POST", "/send"));
await expect.poll(() => db.count("jobs", { status: "done" })).toBe(1);
```

In YAML, add `within: <ms>` to a `db`, `sql`, `received` or `changes` step.

### Snapshot the whole scenario: `trace()`

Because every scenario starts from the same database, ids and rows come out the same on every run. `trace()` returns everything the scenario did at the three boundaries: requests to the app with their responses, calls to each stub with the replies' statuses, and the database changes (with `grpc`, also the gRPC calls to the app with their statuses). Snapshot it, and a change in any of them shows up in review:

```ts
scenario("voting flow", async ({ http, stub, trace }) => {
  stub("slack").on("POST", "/hook").reply(200, "ok");
  const { json } = await http.post("/polls", { title: "Tea or coffee", a: "tea", b: "coffee" });
  await http.post(`/polls/${json.id}/votes`, { choice: "b" });

  expect(await trace()).toMatchSnapshot();
});
```

Dates (`Date` values and ISO strings) become `[date]` and UUIDs `[uuid]`. Mask more with `trace({ keys: ["token"], patterns: [/^tok_/] })`, or use `mask(value, opts)` from `slicetest` on anything else. Update snapshots with `vitest -u`. In YAML, the step is `snapshot: true` (with `mask: [token]`).

A snapshot records what the app does today, bugs included, and `-u` accepts whatever it shows: review a snapshot update like a change to an assertion, and don't let it be the only assertion on behavior a requirement spells out.

The example apps share one snapshot file: the Node and the Python implementation must produce the same trace, byte for byte.

### Sequence diagrams of every scenario

`await diagram()` returns the scenario so far as a [Mermaid](https://mermaid.js.org/) sequence diagram: each request to the app, the stub calls the app made while answering it (GraphQL ones by operation), their replies, the mail it sent and the tables it changed:

```mermaid
sequenceDiagram
  participant test as scenario
  participant app
  participant s_slack as slack (stub)
  participant db as database
  test->>+app: POST /polls
  app->>+s_slack: POST /hook
  s_slack-->>-app: 200
  app-->>-test: 201 id: 1
  Note over app,db: polls +1
```

- **Living documentation.** `npx slicetest --diagrams docs/flows` (or `SLICETEST_DIAGRAMS=docs/flows` with Vitest) writes one Markdown page per scenario file, with a diagram for each scenario. Commit them, and a pull request that changes how the app talks to the outside world shows it as a diagram diff.
- **Failures on GitHub Actions.** A failing scenario's diagram goes to the job summary, collapsed under its name, next to the error.

### HTML report of a run: `--trace` and `--report`

`npx slicetest --report out/report` (or `SLICETEST_REPORT=out/report` with Vitest) writes `out/report/index.html` when the run ends: one self-contained file you can open from disk, attach to a CI run or send to a colleague. `npx slicetest --trace on` writes to `slicetest-report/`. Use `--trace retain-on-failure` for CI, and `npx slicetest show-report [directory]` to open a saved run.

- **Every scenario, in order.** Failed ones are open, with the failure's message, and the filter at the top narrows the list by name, file or status. Each scenario shows its requests to the app and the calls the app made to stubs (and gRPC), laid out on one time line, so a stub call sits inside the request that caused it. Open a call for its headers and bodies.
- **Step details.** Open a YAML step to see its source line, calls, SQL, mail, logs and database changes within the step. TypeScript records the same details per HTTP or gRPC call. Overlapping calls share a window, and background work can arrive outside the step that started it. SQL requires `db.queries`.
- **What it changed.** The tables and rows the scenario inserted, updated and deleted, the mail the app sent, the app's output, and for a failure the same text slicetest prints under it.
- **Secrets stay hidden.** Everything in it has been through the run's [`redact`](#secrets-in-output-redact) settings, the same as the failure output. `docs/guarantees.md` lists what redaction can't hide; treat the page like a CI log.
- **Run results.** Filter by scenario, file or tag. The summary shows failures, skipped tests, tests that passed on retry, and OpenAPI coverage when configured. `trace.json` contains the report with `schemaVersion: 1`.
- **Nothing is fetched, nothing runs from the data.** The page has no external resources, text from the app is escaped, and a content security policy allows only the page's own script (which only adds the filter). Without JavaScript the page is still readable.

The directory is emptied of the earlier run's records when a run starts, so the page holds that run's scenarios. A run that covers part of the suite (a file, `--name`, `--tag`, `--failed`) reports only what ran. The report keeps the first 250 steps per scenario and the latest 500 activity entries. Displayed request and response bodies and DB sections are capped at 20,000 characters, and displayed log, mail and SQL events at 2,000 characters. Step errors are capped at 5,000 characters, application output at 40,000 and failure diagnostics at 60,000. The trace takes an extra pair of database snapshots for each recorded step when a database is enabled.

![A failed login step with masked app output and the database changes](docs/images/trace-report.webp)

### Scenarios

```ts
scenario("name", async ({ http, grpc, db, stub, app, service, container, trace, diagram }) => { ... }, timeoutMs?);
scenario("refunds a charge", async (ctx) => { ... }, { tags: ["payments", "slow"], timeout: 10_000 });
scenario.only / scenario.skip / scenario.todo
scenario.each([{ choice: "a", status: 204 }, { choice: "x", status: 400 }])(
  "voting $choice returns $status",
  async ({ choice, status }, { http }) => { ... },
);
```

Scenarios in one file share an app and a database, so they always run one at a time; `.concurrent` is rejected. Test files do run in parallel, one database per Vitest worker and their own stubs and app process, and requests inside one scenario can overlap (`http.concurrently`): [what is shared and what isn't](docs/state-isolation.md#running-in-parallel).

`scenario.skipIf(condition)` and `scenario.runIf(condition)` take the same arguments as `scenario` and register it as skipped, so the summary shows it, when the condition says so: `scenario.skipIf(!process.env.STRIPE_KEY)("charges a real card", async (ctx) => { ... })`. In YAML, `skip: true` skips a scenario, `skipIf: { env: CI }` skips it when that environment variable is set and not empty, and `runIf: { env: STRIPE_KEY }` runs it only then; both take `equals: prod` to compare the value instead (`runIf: { env: STAGE, equals: prod }`), and a scenario with `only` that a condition leaves out is skipped like any other.

Tags select scenarios across files: `npx slicetest --tag smoke` (repeat `--tag` for any of several, `--tag '!slow'` to leave some out), or `SLICETEST_TAGS=smoke,!slow npx vitest` with your own Vitest config. Scenarios a filter leaves out are reported as skipped. In YAML, `tags: [smoke, payments]` on a scenario.

### Configuration reference

`slicetest.config.yaml` has a JSON Schema for editor completion and checks: put `# yaml-language-server: $schema=./node_modules/slicetest/schema/config.schema.json` on its first line (VS Code with the YAML extension, and other editors using yaml-language-server), as `slicetest init` does. The path is relative to the file and points at the installed package, so it works offline and matches the installed version; without a local install, `init` writes the URL of its version, `https://unpkg.com/slicetest@<version>/schema/config.schema.json`. In YAML, `env` values may be numbers or booleans; they reach the process as strings.

| Option | Default | |
|---|---|---|
| `app.command` | (required) | Shell command. May use `{{app.port}}` and the other placeholders. |
| `app.build` | none | Shell command run once per run before the app starts, while the database starts, e.g. `npm run build` for `next start`. It gets `app.env`'s literal values (Next.js inlines `NEXT_PUBLIC_*` at build time), not those with placeholders. In watch mode it runs again after a change to the app's source, before the rerun. Services take `build` too. |
| `db` | Postgres in a container | Database options (below), or `false` for an app without a database: nothing is started, `{{db.*}}` aren't set and `db.*` in scenarios explains that it's off. `slicetest init` writes `false` when it finds no migrations, no database service and no database library. |
| `app.env` | `{ PORT, DATABASE_URL }` | Values may use `{{app.port}}`, `{{db.url}}` (`postgresql://…`, `mysql://…`, `sqlite:////…`), `{{stub.<name>}}`. For apps that don't take one URL, or a SQLAlchemy URL with a driver (`postgresql+psycopg://{{db.user}}:{{db.password}}@{{db.host}}:{{db.port}}/{{db.name}}`): `{{db.jdbcUrl}}` (`jdbc:postgresql://…`), `{{db.adoNet}}` (an ADO.NET connection string, `Host=…;Port=…;Database=…;Username=…;Password=…`, for .NET's `ConnectionStrings__Default`), `{{db.host}}`, `{{db.port}}`, `{{db.name}}`, `{{db.user}}`, `{{db.password}}`. The rest of `process.env` is inherited. |
| `app.cwd` | vitest root | |
| `app.ready` | `{ path: "/" }`, or `{ grpc: true }` with a top-level `grpc` on the app's port | Poll a path until it answers below 500, `{ log: "listening" \| /regex/ }`, or `{ grpc: true }`: wait until the port completes an HTTP/2 handshake. Also on `services`. |
| `app.readyTimeout` | `30000` | |
| `app.restart` | `"never"` | `"scenario"`: stop the process before each scenario's reset and start it after, so nothing in its memory survives. Also on `services`. See [state between scenarios](docs/state-isolation.md). |
| `app.reset` | none | `{ path, method?, timeout? }`: an endpoint the app serves to drop its in-process state, called (`POST` by default) after the reset and before each scenario. `path` is a path on the app, `method` one of GET / POST / PUT / PATCH / DELETE / HEAD. Redirects aren't followed and a status of 300 or more fails the scenario. Also on `services`. |
| `app.idle` | none | `{ path, method?, timeout? }`: an endpoint that answers 2xx once the app has no background work left, polled (`GET`) after each scenario for up to `timeout` (5000 ms, at most 600000) or the time the test's own timeout leaves. If it's still busy, the scenario fails and the process is restarted. Also on `services`. |
| `app.scope` | `"file"` | `"worker"`: start the app (and stubs, services) once per Vitest worker and keep it for all of that worker's test files, for apps that start slowly. Sets Vitest's `isolate: false`. |
| `db.engine` | `postgres`, or `mysql` / `mssql` for a `mysql://` / `sqlserver://` URL | `postgres`, `mysql` (see [MySQL](#mysql)), `mssql` (see [SQL Server](#sql-server)) or `sqlite` (see [SQLite](#sqlite)). |
| `db.acceptEula` | `false` | `true` accepts the Microsoft SQL Server EULA for the container slicetest starts with `db.engine: mssql`; the image doesn't start without it. Not needed with `db.url`. |
| `db.migrate` | none | `{ atlas: { dir } }`, `{ sql: "file-or-dir" }` or `{ command, inputs?, env? }`. A `sql` directory is applied in name order with version numbers compared as numbers (`V2__` before `V10__`), leaving out rollbacks: `*.down.sql` (golang-migrate, sqlx, Diesel), Flyway undo files (`U2__…`) and the down section of goose (`-- +goose Down`) and dbmate (`-- migrate:down`) files. The command gets `DATABASE_URL`, and both it and `env` may use the `{{db.*}}` placeholders, for tools that read other variables: `{ command: "php artisan migrate --force", env: { DB_HOST: "{{db.host}}", DB_DATABASE: "{{db.name}}" } }`, `{ command: "dotnet ef database update --connection \"{{db.adoNet}}\"" }`. |
| `db.seed` | none | A file, or a list of files run in that order, re-run after every reset: SQL, or YAML / JSON rows per table (`plans: [{ id: 1, name: free }]`), inserted with the engine's own quoting, so one seed serves Postgres, MySQL and SQLite. After rows with explicit ids, Postgres sequences are moved past them so the app's next insert doesn't collide (MySQL and SQLite do that themselves). |
| `db.schemas` | `["public"]` (`["dbo"]` on SQL Server) | Schemas whose tables are reset. |
| `db.keep` | `[]` | Extra tables (`name` or `schema.name`) never truncated. |
| `db.ignoreChanges` | `[]` | Columns (`updated_at`, `orders.synced_at`) and tables (`sessions.*`) left out of `db.changes()`, `trace()` and the failure output. |
| `db.neon` | `false` | For Neon's serverless driver over HTTP: `{{db.url}}` is a Neon-style URL and slicetest answers the driver's queries from the test database ([Neon](#neon-and-vercel-postgres)). |
| `db.queries` | `false` | Point the app at a proxy that records its SQL (Postgres, MySQL), for [`db.queries()`](#dbqueries--the-sql-the-app-ran-from-any-language). |
| `db.url` | `$SLICETEST_DATABASE_URL`, else a container | Use an existing Postgres server (e.g. a CI service container) instead of Testcontainers. |
| `db.image` | `postgres:19-alpine` / `mysql:9.7` / `mcr.microsoft.com/mssql/server:2025-latest` | |
| `db.server` | `$SLICETEST_DB_SERVER`, else `auto` | How to start the server when there's no `db.url`: `auto` (a container, else [PostgreSQL installed on the machine](#without-docker-postgresql-installed-on-the-machine) when no container runtime answers), `container`, or `local` (Postgres only). The variable is ignored by MySQL, SQL Server and SQLite projects. |
| `db.reuse` | on, unless `CI` is set or `db.url` is given | Keep the container between runs and cache the migrated template. The cache key is the migration files' contents; for `{ command }`, list what it reads in `inputs: ["prisma/migrations"]`, or it migrates every run. Databases left by killed runs are dropped after a day. Remove the container (`docker rm -f` / `podman rm -f`) to start clean; for the installed PostgreSQL, the cluster and its server stay in the temp directory instead (see [Without Docker](#without-docker-postgresql-installed-on-the-machine)). |
| `containers` | `{}` | Dependencies as containers: `{ name: { image, port, env?, command?, ready?: { log }, reset? } }`. See [Containers](#containers-redis-search-s3-and-other-dependencies). |
| `mail` | `false` | Start an SMTP server at `{{mail.host}}` / `{{mail.port}}` and collect the app's mail. See [Mail](#mail-catch-what-the-app-sends). |
| `auth` | `false` | `true` or `{ audience, claims }`: an OpenID Connect issuer at `{{auth.issuer}}` (JWKS at `{{auth.jwks}}`) whose tokens scenarios mint with `auth.token()`. See [Auth](#auth-a-real-openid-issuer-tokens-with-any-claims). |
| `services` | `{}` | Other processes: `{ name: { command, env?, cwd?, ready?, readyTimeout? } }`. Without `ready` a service is not waited for. |
| `redact` | built-in credential names | `{ keys?, headers?, columns?, patterns?, defaults? }`: what is hidden from output, reports, recordings and saved scenarios besides the built-in names, headers and token shapes; `false` shows everything. See [Secrets in output](#secrets-in-output-redact). |
| `offline` | `false` | Refuse the app's HTTP(S) calls to hosts no stub intercepts, and fail the scenario naming them. |
| `network` | from the environment | `{ proxy?, noProxy?, ca? }` for a company network: the upstream proxy for hosts no stub answers and for recording (`http://user:password@host:port`, sent as Basic; `false` to connect directly; default `HTTPS_PROXY` / `HTTP_PROXY`), the hosts reached without it (default `NO_PROXY`), and CA files (PEM or DER) trusted on top of those found on the machine. PAC files, NTLM / Kerberos and SOCKS aren't supported. See [Corporate networks](docs/corporate-network.md). |
| `strictStubs` | `false` | Fail a scenario that registered a stub route the app never called, so a test can't pass without reaching the code it set up for. Exempt a route with `.optional()` (YAML `optional: true`). Unused routes are listed in the failure output either way. |
| `workers` | Vitest's default | Most Vitest workers (`maxWorkers`). Each has its own app and database. |
| `timeout` | `5000` | How long a scenario may run, in ms (Vitest's `testTimeout`), unless the scenario sets its own `timeout`. `npx slicetest --timeout <ms>` overrides it for one run; a `testTimeout` in your own Vitest config takes precedence. Every wait (`within`, `log`, `mail`) and `restart: scenario`'s boot count toward it. |
| `stubs` | `[]` | Names of stubbed services, or `{ name, openapi?, grpc?, autoReply?, upstream?, recordings?, hosts? }`: check calls against the provider's spec, answer from it, [replay recordings](#recording-a-real-service) of the real service, or answer for [hard-coded hosts](#hard-coded-hosts-hosts). `grpc: { proto, include? }` makes it a [gRPC](#grpc-stubs-the-apps-own-grpc-api-and-proto-contracts) server checked against those `.proto` files (not together with `openapi`). |
| `openapi` | none | The app's OpenAPI 3 spec, or `{ spec, minCoverage }`, or `{ fromApp: "/v3/api-docs" }` for a spec the running app serves (springdoc, FastAPI's `/openapi.json`, NestJS). Every response must match it; the run ends with a coverage report. |
| `grpc` | none | The app's own gRPC API: `{ proto, include?, separatePort?, minCoverage? }`. Scenarios call it with `grpc.call()` (YAML `grpc:` steps), on `{{app.port}}`, or on `{{app.grpcPort}}` with `separatePort: true`; replies are checked against the files and the run ends with method coverage. See [gRPC](#grpc-stubs-the-apps-own-grpc-api-and-proto-contracts). |
| `http` | `{}` | Default `headers` / `query` for every request. |

The config is validated up front: a missing `app.command`, an ambiguous `db.migrate` or a duplicate stub name fails with a clear message instead of a timeout.

## YAML scenarios

Everything above is also available as data, for teams that don't write JavaScript. Files named `*.scenario.yaml` are picked up automatically, next to your `.test.ts` files, and run with the same app, database and stubs:

```yaml
# yaml-language-server: $schema=../node_modules/slicetest/schema/scenario.schema.json
scenarios:
  - name: creating a poll stores it and notifies Slack
    steps:
      - stub: slack
        on: POST /hook
        reply: { status: 200, body: ok }

      - request: POST /polls
        json: { title: Dogs or cats?, a: Dogs, b: Cats }
        expect:
          status: 201
          json: { id: { $type: number } }
        capture: { pollId: json.id }

      - db: polls
        where: { title: Dogs or cats? }
        expect:
          rows: [{ id: "{{pollId}}", option_a: Dogs }]

      - received: slack
        call: POST /hook
        times: 1
        when:
          json: { text: "New poll: Dogs or cats?" }

      - changes:                  # and nothing else was written
          polls: { inserted: 1 }

  - name: voting {{choice}} returns {{status}}
    each:
      - { choice: a, status: 204 }
      - { choice: x, status: 400 }
    steps:
      - request: POST /polls/1/votes
        json: { choice: "{{choice}}" }
        expect: { status: "{{status}}" }
```

| Step | Keys |
|---|---|
| `stub: <name>` | `on: METHOD /path` (`:params` allowed), `graphql: <operation>` or `grpc: <package.Service/Method>`, `when: { query, headers, json, form, body, variables }` (`{ json, metadata }` for gRPC), one of `reply: { status, headers, body }` (`{ file }` for a fixture file, `{ data, errors }` for GraphQL, `{ message }` or `{ stream, interval }` with `metadata`, `trailers` for gRPC) / `sequence: [...]` / `fail: <status>` or `{ status, message, metadata, trailers }` (gRPC) / `networkError: true`, plus `times`, `delay`. Replies may echo the call: `{{call.params.id}}`, `{{call.json.name}}`, `{{call.form.amount}}`, `{{call.variables.id}}`, `{{call.metadata.x-tenant}}`. |
| `submit: <button>` | `form`, `fields` (`{ file: path }` for a file input), `headers`, `follow`, `expect: { status, headers, json, text }` (`status` may be a class, `2xx`, or a list, `[200, 204]`; `duration: 300` fails a response slower than 300 ms, `duration: { $lt: 300 }` takes matchers; `cookies: { sid: { httpOnly: true, sameSite: Lax }, tracking: null }` checks the cookies it sets and their attributes, `null` for one it must not set; `events: [{ event: message_start }, { data: "[DONE]" }]` checks a `text/event-stream` response's events in order, others allowed between), `capture` (also from `events.0.data.id`). Submits a form of the page the last request returned, like `http.submit()`; `submit: true` presses the form's only button. |
| `request: METHOD /path` | `headers`, `query`, one of `json` / `form` / `multipart` / `body` / `graphql: { query, variables, operationName }`, `expect.schema` (a JSON Schema, or `../openapi.yaml#/components/schemas/Poll` relative to the file), `follow`, `expect: { status, headers, json, text }` (a header set to `null` must be absent: `x-powered-by: null`), `capture`. `timeout: <ms>` fails it, by name, when the app doesn't answer in time. `concurrency: n` sends it `n` times at once; `expect` then applies to each response, and `expect.statuses: { 201: 1, 409: 9 }` counts them (classes count the responses no listed code takes: `{ 201: 1, 4xx: 9 }`). |
| `grpc: <package.Service/Method>` | `message` (a list for a client stream), `metadata`, `timeout`, `expect: { status, statusMessage, message, messages, metadata, trailers, duration }` (`status` defaults to `OK`, by name or code), `capture` (from `status`, `code`, `statusMessage`, `message`, `messages`, `metadata`, `trailers`), `within`, `every`. Calls the app's gRPC API, like `grpc.call()`. |
| `insert: <table>` | `rows`, `capture` (from `row` / `rows`) |
| `request` with `auth` | `auth: true` or the claims: sends a bearer token from the `auth` issuer |
| `request` with `webhook` | `{ provider, secret, event, stale, invalidSignature }`: signs the body like that provider's deliveries |
| `chaos: <stub>` | `failFirst`, `errorRate`, `statuses`, `networkErrorRate`, `latency`, `seed` — like `stub(name).chaos()` |
| `make: <table>` | `rows` (a mapping, or a list for several rows), `count`, `capture` (from `row` / `rows`) — like `db.make()` |
| `db: <table>` | `where`, `orderBy`, `expect: { rows, count }`, `capture` |
| `sql: <query>` | `params`, `expect: { rows, count }`, `capture` |
| `received: <stub>` | `call: METHOD /path`, `graphql: <operation>` or `grpc: <package.Service/Method>`, `when`, `times` (exact; default at least once) |
| `order: [...]` | Calls to stubs in the order they must have come, others allowed between: `"stripe POST /v1/charges"`, `"billing billing.v1.Billing/Charge"`, `{ stub, call, when }` or `{ stub, grpc, when }`. Like `toHaveReceivedInOrder`. |
| `log: <regex>` | `from` (a service; default the app), `within` (ms, default 5000). Waits for a matching line printed during the scenario. |
| `changes: { <table>: { inserted, updated, deleted } }` | Each is a count or a list of subset rows (`updated` matches the row after the update). Tables that aren't listed must be unchanged. `ignore: [updated_at, sessions.*]` leaves out columns and tables. |
| `checkpoint: true` | Later `changes` steps only see what happens after this step. |
| `set: { name: value }` | Defines variables for later steps, e.g. `{ orderId: "{{$uuid}}", expires: "{{$now+1d}}" }`. |
| `mail: { to, from, subject, text, html }` | `times` (exact; default at least one), `within` (ms, default 5000), `capture` from the last match (`subject`, `text`, `links.0`). Waits for mail the app sends. `{}` matches any message. A field takes a string or `{ $regex, $options }`. |
| `use: <definition>` | `with: { param: value }`. Runs the steps of a `define:` entry. |
| `snapshot: true` | The scenario's [trace](#snapshot-the-whole-scenario-trace) so far must match its stored snapshot. `mask: [keys]` hides more values. |

A gRPC scenario, against the config in [gRPC](#grpc-stubs-the-apps-own-grpc-api-and-proto-contracts):

```yaml
- stub: billing
  grpc: billing.v1.Billing/Charge
  when: { json: { customer_id: c2 }, metadata: { authorization: { $regex: "^Bearer " } } }
  reply: { message: { id: "ch_{{call.json.customerId}}", status: SUCCEEDED } }
- grpc: orders.v1.Orders/PlaceOrder
  message: { customer_id: c2, amount: 800 }
  expect: { message: { status: PAID, chargeId: ch_c2 } }
  capture: { order: message.id }
- grpc: orders.v1.Orders/GetOrder
  message: { id: nope }
  expect: { status: NOT_FOUND, statusMessage: { $contains: "no such order" } }
- received: billing
  grpc: billing.v1.Billing/Charge
  times: 1
```

`db`, `sql`, `received` and `changes` steps take `within: <ms>` to retry until they pass, for effects the app applies asynchronously. A `request` step with `within` sends the request again (every 200 ms, or `every: <ms>`) until its `expect` passes, for a job the app answers `202` and finishes later:

```yaml
- request: POST /exports
  expect: { status: 202 }
  capture: { job: json.id }
- request: GET /exports/{{job}}
  within: 10000
  expect: { json: { status: done } }
  capture: { file: json.url }
```

Every wait (`within`, `log`, `mail`) ends shortly before the scenario's own timeout, which is Vitest's 5000 ms unless the scenario sets `timeout:`; the failure then names what it waited for and says the timeout cut it short. A `within: 10000` needs a scenario `timeout:` above it.

- `reply: { file: replies/charge.json }` answers with a file relative to the scenario file: `.json` and `.yaml` are sent as JSON and may still use `{{call.*}}`, other files as they are (images, PDFs, CSV), with a content type from the extension unless `headers` set one. Large provider payloads stay out of the scenario.
- `multipart:` sends `multipart/form-data`: plain values are fields, `{ file: fixtures/avatar.png }` uploads a file (relative to the scenario file, content type from its extension, or `type` / `filename`), `{ content: ..., filename: notes.json }` an inline one, and a list sends a field several times.
- `request:` also takes a captured URL of the app, e.g. `GET {{link}}` after capturing a link from a mail.
- `{{name}}` inserts a captured value or an `each` field. A string that is only `{{name}}` keeps the value's type, so `id: "{{pollId}}"` compares as a number.
- Built-ins: `{{$uuid}}` (a new one each time), `{{$seq}}` (1, 2, 3… per scenario, the same on every run), `{{$now}}` (ISO time), `{{$today}}` (`YYYY-MM-DD`, UTC), `{{$timestamp}}` (Unix seconds) and `{{$timestampMs}}`; the time ones take an offset: `{{$now+7d}}`, `{{$timestamp-30m}}` (`ms`, `s`, `m`, `h`, `d`). `{{env.NAME}}` reads an environment variable, for tokens a CI job provides. In a stub's reply they're evaluated per call, so `id: "ch_{{$seq}}"` gives each call its own id.
- Expected `json`, `rows` and `headers` are subsets: extra keys are fine. Values match loosely with:

  | Matcher | Matches |
  |---|---|
  | `{ $type: number }` | `string`, `number`, `integer`, `boolean`, `array`, `object`, `null` |
  | `{ $regex: "^ch_" }` | a string the pattern finds |
  | `{ $regex: "^ab", $options: i }` | the same with flags (`i`, `m`, `s`, …), as in MongoDB |
  | `{ $contains: "ok" }` | a string with that substring, or a list with a matching item (`{ $contains: { sku: a } }`) |
  | `{ $gte: 1, $lt: 10 }` | numbers (also decimals that `numeric` / `DECIMAL` columns return as strings, `"12.50"`), or strings such as ISO dates (`{ $gte: "2026-01-01" }`); also `$gt`, `$lte` |
  | `{ $closeTo: 9.99 }` | a number within ±0.005 (`[9.99, 0.1]` for another tolerance), for floats and computed totals; decimal strings too |
  | `{ $len: 3 }` | a string or list of that length; `{ $len: { $gte: 1 } }` |
  | `{ $oneOf: [paid, pending] }` | any of the values (or matchers) |
  | `{ $not: "" }` | anything the value or matcher doesn't match |
  | `{ $format: uuid }` | `uuid`, `email`, `date`, `date-time`, `time`, `uri`, `hostname`, `ipv4`, `ipv6`, `ulid`, `integer` (a string of digits), `jwt` (three base64url parts with a JSON header naming its `alg`; the signature isn't checked) |
  | `{ $any: true }` | anything but `null` / missing |
  | `{ $absent: true }` | the key isn't there at all (`null` is there): `password_hash: { $absent: true }` checks a response doesn't leak it. Expected JSON is otherwise a subset, so extra keys pass unless named this way |

  Several `$` keys in one mapping must all hold.
- A file-level `setup:` list runs at the start of every scenario. `skip`, `only`, `skipIf`, `runIf`, `timeout` and `tags` work per scenario.
- A file-level `define:` names step lists that `use:` steps run, like functions: `params` are given with `with:` and are `{{variables}}` inside, and what the steps capture is visible after the `use` (see below).
- Mistakes are reported with the file and line before anything runs (`polls.scenario.yaml:12: unknown key "stauts" in expect`). A failing step reports its file, line and step number. The JSON Schema in `schema/` gives editors completion and inline errors.

### Reusing steps: `define` and `use`

```yaml
define:
  signed up:
    params: [email]
    steps:
      - request: POST /signup
        json: { email: "{{email}}", password: hunter22 }
        expect: { status: 201 }
        capture: { userId: json.id }
      - request: POST /login
        json: { email: "{{email}}", password: hunter22 }
        capture: { token: json.token }

scenarios:
  - name: a new user has an empty cart
    steps:
      - use: signed up
        with: { email: ada@example.com }
      - request: GET /users/{{userId}}/cart
        headers: { authorization: "Bearer {{token}}" }
        expect: { json: { items: [] } }
```

A definition is a list of steps, or `{ params, steps }`, and may `use` other definitions. Unknown names, missing or extra `with` keys and definitions that use themselves are reported with their line before anything runs. A failing step inside one names the whole path: `cart.scenario.yaml:5 (a new user has an empty cart, step 1: use signed up → step 2: POST /login)`.

### Without any JavaScript: `npx slicetest`

Put the plugin options in `slicetest.config.yaml` and run the CLI. It needs Node, but no `package.json` scripts, TypeScript or Vitest config. To add TypeScript scenarios later, `slicetest()` without options in a `vitest.config.ts` reads the same file (`slicetest("path/to/config.yaml")` for another one):

```yaml
# slicetest.config.yaml
app:
  command: python server.py
  env: { PORT: "{{app.port}}", DATABASE_URL: "{{db.url}}", SLACK_WEBHOOK_URL: "{{stub.slack}}/hook" }
  ready: { path: /health }
db:
  migrate: { command: alembic upgrade head }
stubs: [slack]
```

```sh
npx slicetest                 # every *.scenario.yaml under the config's directory
npx slicetest polls -t voting # filter by file and scenario name
npx slicetest --watch         # re-run on changes to scenarios and to the app's own source (any language)
npx slicetest --failed        # only the scenarios that failed the last time they ran
npx slicetest list --tag smoke # what would run: file, line, tags, steps (--json for tools: schema/list-output.schema.json)
npx slicetest -u              # rewrite `snapshot: true` snapshots that no longer match
npx slicetest --reporter junit --output-file reports/slicetest.xml   # GitLab, Jenkins, CircleCI test reports
npx slicetest --shard 2/4     # the second of four parts, for parallel CI jobs
npx slicetest --shuffle       # scenarios in a random order (the seed is printed): a scenario that only passes after another one leans on state the reset doesn't clear
npx slicetest --shuffle --seed 1791208846  # that order again
npx slicetest --retry 2       # run a failing scenario up to twice more (each attempt after a fresh reset)
npx slicetest --repeats 5     # run every scenario five more times, each after a fresh reset, and fail if any run fails: finds the flaky one that --retry would hide
npx slicetest --report out/report   # also write an HTML report of the run to out/report/index.html
npx slicetest --bail 1        # stop after the first failed scenario,, for a fast red on CI
npx slicetest --timeout 30000 # how long a scenario may run, 5000 ms by default; `timeout:` in the config sets it for every run, and a scenario's own `timeout` still wins
npx slicetest --version       # the installed version; an unknown option names the nearest one
```

### Watch mode, and running only what failed

`--watch` reruns a scenario file when you save it, as Vitest does, and also when the app's own source changes, whatever its language: every file under the `cwd` of `app` and of each of `services` counts, except what builds, runs and tools write there (`node_modules`, `__pycache__`, `target`, `build`, `dist`, `bin`, `obj`, `tmp`, `log`, `.venv`, `vendor`, `*.log`, SQLite files, snapshots, …), files git ignores, test files and scenarios (Vitest reruns those itself), and what the run writes (`--diagrams`, `--output-file`). After such a change, `app.build` (and each service's `build`) runs again, the app is started fresh for the rerun, and every scenario runs:

```
slicetest: app/handlers.py changed; restarting the app and rerunning
```

When the rebuild fails, every scenario fails with the build's output until the next change fixes it, rather than running against the previous build. A change to the migrations (`db.migrate`'s `sql`, `atlas` directory or `inputs`) or to the config file can't be applied by a rerun, because the template database is migrated once per run; slicetest says so, and the next `npx slicetest --watch` picks it up.

After every run, slicetest remembers which scenarios failed (in `node_modules/.cache/slicetest/last-failed.json`) and ends a failing run with `Run only those again with: npx slicetest --failed`. `--failed` runs only those, with the same filters as `-t`: a scenario that passes leaves the list, one that wasn't run keeps its place, and when the app couldn't start, every scenario of that file counts as failed. It can't be combined with `-t` or file filters; `--tag`, `--retry` and `--watch` work with it.

### Scenarios from your OpenAPI spec: `npx slicetest gen`

```sh
npx slicetest gen                 # uses `openapi` from slicetest.config.yaml, or --spec openapi.yaml
npx slicetest gen --uncovered     # only the documented responses the last run didn't produce
```

writes `scenarios/<resource>.gen.scenario.yaml` with one scenario per documented response. Requests are built from the spec's examples and schemas. A path that needs an id gets a step that creates the resource first through the collection's `POST` and captures its id. A 404 on a made-up id and a 400/422 on an empty body are runnable as is; other responses are generated as `skip: true` scenarios marked TODO, so the skipped list in the test output is what's left to cover. Existing files are kept unless you pass `--force`.

Operations that the spec protects with a bearer token (`http: bearer`, `oauth2` or `openIdConnect` security) get `auth:` on their requests, with the scopes the spec requires in the token's `scope` claim, and their 401 responses become runnable scenarios that send no token. With [`auth`](#auth-a-real-openid-issuer-tokens-with-any-claims) in the config, the generated scenarios run against the app's real token checks.

The generated expectations come from the spec, so a mistake in the spec is copied into them; review the scenarios before committing them, as you would code (see [tests written by an AI agent](docs/guarantees.md#tests-written-by-an-ai-agent)).

`--uncovered` reads the coverage the last run left in `node_modules/.cache/slicetest/`, which closes the loop: run, look at the ✗ in the coverage table, `gen --uncovered`, fill in the TODOs.

### Record a scenario by using the app: `npx slicetest record`

The fastest way to a first scenario is to do the thing once. `record` starts the database, the stubs and the app exactly as a test run would, plus a proxy in front of the app:

```
$ npx slicetest record
Recording. Use the app through http://127.0.0.1:52301 (it forwards to http://127.0.0.1:52288).
Everything it does is captured: responses, calls to stubs, database changes.
Press Enter (or Ctrl+C) to finish and write the scenario.

Wrote scenarios/recorded-20261001-091500.scenario.yaml: 3 request(s), 1 stub route(s), changes in polls, votes.
Replay it with: npx slicetest scenarios/recorded-20261001-091500.scenario.yaml
```

Point a browser, curl, Postman or a mobile build at the proxy URL and go through the flow. The scenario it writes has:

- a `stub` step for every answer a stubbed service gave (from `autoReply`, or a real service with `upstream` and `SLICETEST_RECORD`), so the replay needs neither;
- a `request` step per request with the status and body to expect, where dates and UUIDs only have to be strings, and a `capture` for any value that a later request reuses (`POST /orders` → `GET /orders/{{id}}`);
- `received` steps for the calls the app made to stubs, and a closing `changes` step with the rows written per table.

Requests for scripts, styles and images are left out. The file starts with a comment of what to review: it is a starting point, and the assertions that matter to you are yours to tighten. `--out` names the file, `--port` fixes the proxy's port.

### Try a change against the running app: `npx slicetest session`

While you (or a coding agent) are still writing an endpoint, `session` shows what a request actually did, without writing a scenario first. It starts the database, the stubs, `services` and the app the way a run does (with Docker, or PostgreSQL installed on the machine), keeps them running, and returns once the app is ready. Each request then reports what happened while it ran. Say the handler just written for `POST /polls` also writes a vote and posts to Slack twice:

```
$ npx slicetest session start
Session running. The app is at http://127.0.0.1:41377.
$ npx slicetest session stub slack POST /hook --status 200 --body ok
$ npx slicetest session request POST /polls --json '{"title":"Dogs or cats?","a":"Dogs","b":"Cats"}'
POST /polls → 201 (14ms)  {"id":2}
  content-type: application/json

database changes:
  polls: 1 inserted
    + {"id":2,"title":"Dogs or cats?","option_a":"Dogs","option_b":"Cats"}
  votes: 1 inserted
    + {"id":1,"poll_id":2,"choice":"a"}

stub calls:
  slack: POST /hook → 200
  slack: POST /hook → 200

SQL (4 statements, most frequent first):
  …

app output: (none)
```

Here the stray `votes` row and the second Slack call are visible before any test exists. The report has the response, and for that request only: database changes, stub calls (one no route answered comes with the closest route and the first difference), OpenAPI mismatches, the SQL with `db.queries`, mail, calls to hosts no stub intercepts, the app's and services' output, and a process that exited. With `app.idle` it waits for the app's background work first. `--format json` gives the same as JSON, with `"schemaVersion": 1` first; [schema/session-output.schema.json](schema/session-output.schema.json) describes each command's answer.

```sh
npx slicetest session request GET /polls/2 -H 'Accept-Language: ja'   # also --form, --body, --auth [--claims '{"sub":"u1"}']
npx slicetest session request gRPC orders.v1.Orders/PlaceOrder --json '{"customer_id":"c1","amount":1200}' -H 'x-tenant: t1'   # the app's gRPC API: status and reply
npx slicetest session stub billing gRPC billing.v1.Billing/Charge --json '{"id":"ch_1"}'   # or --status UNAVAILABLE; a list for a stream
npx slicetest session make polls '{"title":"Tea?"}'                  # a row that fits the schema (--count n)
npx slicetest session db votes --where '{"poll_id":2}'               # or --sql 'select …'
npx slicetest session reset                                          # database back to the seed, stubs and cookies cleared
npx slicetest session save polls-create                              # the steps since start / reset → scenarios/polls-create.scenario.yaml
npx slicetest session stop
npx slicetest polls-create                                           # from then on, an ordinary scenario
```

When the app's source changes (by the same rules as `--watch`), the next request runs `app.build`, restarts the app and services and says so; an app that exited is started again too. A change to the migrations or the config needs `session stop` and `start`, and the report says that instead. Cookies the app sets are kept from request to request.

Credentials in a report show as [`[redacted]`](#secrets-in-output-redact). To send one the app issued, refer to the earlier response instead of copying it: `{{last.json.<path>}}` is the value in the latest response that has it, and `save` writes it as a `capture`.

```sh
npx slicetest session request POST /login --json '{"email":"a@example.com","password":"test-password"}'   # → {"access_token":"[redacted]"}
npx slicetest session request GET /me -H 'Authorization: Bearer {{last.json.access_token}}'
```

`save` writes the `stub` and `make` steps and the requests in the order they ran (gRPC ones as `grpc:` steps and gRPC stub steps), the status and body each request got as its expectation (dates and UUIDs loosened, as `record` does), a `capture` for any value a later request reuses, the calls the app made to stubs, and the rows written per table. Those expectations are what the app answered, not what it should answer: review them before committing. A credential in a response is expected by its type (`{ $type: string }`) and one in a stub's reply is written as `[redacted]`. Detected secret inputs are replaced with environment references. The file header and command output list the variable names and their locations. Set them to test values before replaying: `{{env.NAME}}` takes text and `{{envJson.NAME}}` takes JSON for values such as a number or object. A reference in the request line takes a URL-encoded path and query. `--out` names the file, `--force` overwrites it.

One session runs per project; its address is in `node_modules/.cache/slicetest/session.json` and its output in `session.log` next to it. The control URL listens on `127.0.0.1` only and takes a random token from that file; the file and the log are readable by their owner only (on Windows, by the directory's permissions).

### On GitHub Actions

Nothing to configure. When `GITHUB_ACTIONS` is set, a failing YAML step is annotated on its own line of the `.scenario.yaml` file in the pull request (Vitest already does this for TypeScript tests), and the job summary gets a table of the failed steps and the OpenAPI coverage table, with ✅ / ❌ per documented response. A coverage below `minCoverage` is annotated on the spec file.

### Is everything in place? `npx slicetest doctor`

Checks what a run needs before it starts, instead of failing with a timeout halfway: the config, the container runtime or the installed PostgreSQL a run would start, with its version against `db.image` and the user it runs as under root (or the database server at `db.url` / `SLICETEST_DATABASE_URL`, with the password hidden), the migrations, seed and working directories, the `atlas` CLI, `mysql2` for MySQL, `mssql` and an accepted license for SQL Server, the programs the app and services start, the OpenAPI files and missing recordings, whether each image is there or can be pulled, and, for a project with `hosts`, `offline`, recordings or `network`, the upstream proxy and the CAs it found ([Corporate networks](docs/corporate-network.md#checking-it-npx-slicetest-doctor)). Each problem says what to do, and the exit code is 1 when something must be fixed, so it also works as the first step of a CI job.

```
  ✓ Node.js 24.13.0
  ✓ config slicetest.config.yaml
  ✗ no database server
      no container runtime (Could not find a working container runtime strategy), and no PostgreSQL installed (looked on PATH, in /usr/lib/postgresql/*/bin, /usr/pgsql-*/bin). Start Docker or a Podman machine (`podman machine start`), install PostgreSQL, or set SLICETEST_DATABASE_URL / db.url to an existing database server
  ✓ migrations migrations
  ! stub github: no recordings yet (recordings/github.yaml)
      run once with SLICETEST_RECORD=github to record https://api.github.com

1 problem(s) to fix before running.
```

## Neon and Vercel Postgres

Apps on Neon's serverless driver (`neon()` from `@neondatabase/serverless`, `drizzle-orm/neon-http`, `@vercel/postgres`'s `sql`) send each query over HTTPS to Neon, not to a Postgres port. With `db: { neon: true }`, `{{db.url}}` is a Neon-style connection string, and slicetest answers the driver's HTTP queries (single statements and `transaction()` batches) from the test database. The driver, its type parsing and its errors (with Postgres's `code`) are the real ones; `db.queries` sees the SQL. `slicetest init` sets it when the driver is a dependency. The driver's WebSocket mode (`Pool`, `Client`) isn't covered.

With Drizzle, `drizzle-kit push` and `migrate` connect through the project's driver; with only Neon's installed, they try a WebSocket a local server doesn't answer, and exit 0 anyway (slicetest stops when a migration leaves the database without tables). Generate the SQL instead (`npx drizzle-kit generate`) and let slicetest apply it: `migrate: { sql: db/migrations }`, which `slicetest init` reads from `drizzle.config`'s `out`.

## Clerk

Clerk verifies session tokens with keys from its Backend API, and reads users from it. Both are stubbed, and the tokens come from slicetest's issuer, so requests run as any user, with no Clerk account:

```yaml
# slicetest.config.yaml (what `slicetest init` writes when @clerk/nextjs is a dependency)
app:
  env:
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: pk_test_Y2xlcmsuc2xpY2V0ZXN0LnRlc3Qk   # base64 of "clerk.slicetest.test$"
    CLERK_SECRET_KEY: sk_test_slicetest
auth: true
stubs:
  - name: clerk
    hosts: [api.clerk.com, clerk.slicetest.test]
```

```ts
function signIn({ auth, stub }: ScenarioContext, id = "user_1", email = "ada@example.com") {
  stub("clerk").on("GET", "/v1/jwks").reply(200, auth.jwks);   // the keys Clerk verifies tokens with
  stub("clerk").on("GET", `/v1/users/${id}`).reply(200, {
    object: "user", id, first_name: "Ada", last_name: null, primary_email_address_id: "e1",
    email_addresses: [{ object: "email_address", id: "e1", email_address: email, verification: { status: "verified" }, linked_to: [] }],
    phone_numbers: [], web3_wallets: [], external_accounts: [], created_at: 0, updated_at: 0,
  });
  return auth.header({ sub: id, sid: "sess_1" });
}

scenario("checkout as a signed-in user", async (ctx) => {
  const res = await ctx.http.post("/api/checkout", undefined, { headers: signIn(ctx) });
  expect(res).toHaveStatus(200);
});
```

`CLERK_JWT_KEY` with `{{auth.publicKey}}` would avoid the JWKS stub, but Next.js inlines environment variables into middleware at build time, before the key exists. Without a token, `auth.protect()` in middleware answers API routes with 404.

## Spring Boot and other JVM apps

`slicetest init` recognizes Spring Boot (Gradle or Maven, also in a `backend/` folder) and writes:

```yaml
app:
  cwd: backend
  build: ./gradlew bootJar -q      # built once: workers don't compile at once, bootRun downloads nothing
  command: ./gradlew bootRun -q
  env:
    SERVER_PORT: "{{app.port}}"
    SPRING_DATASOURCE_URL: "{{db.jdbcUrl}}"       # overrides application.yml
    SPRING_DATASOURCE_USERNAME: "{{db.user}}"
    SPRING_DATASOURCE_PASSWORD: "{{db.password}}"
  ready: { path: /actuator/health }
  readyTimeout: 120000
  scope: worker                    # one JVM per worker, kept for all of its test files
workers: 2
```

Starting a JVM takes seconds, so by default (`scope: file`, one app per test file) the start-up dominates: 8 test files took 28 s on a Spring Boot 4 app. With `scope: worker` the app is started once per Vitest worker and kept for every file that worker runs, and `workers` caps how many there are: 18 s with the default worker count, 10 s with 2, 8 s with 1. Scenarios stay independent, since the database, stubs and cookies are reset between them either way; what's shared is the app process (and its in-memory state, such as caches).

Springdoc serves the spec at `/v3/api-docs`: `openapi: { fromApp: /v3/api-docs }` checks every response against it and reports its coverage, without a spec file in the repository. Generated specs often miss error responses and nullable fields, which this makes visible. Each worker validates against the spec served by its app process.

Apps that run Hibernate with `ddl-auto: validate` against schema-owning migrations (Atlas, or a migration command) work as they are: slicetest migrates, Hibernate validates the result at start-up. For a faster start, build a jar once with `build: ./gradlew bootJar -q` and run `command: java -jar build/libs/app.jar`. Calls to hard-coded hosts (GitHub, Google, …) are caught with [`hosts`](#hard-coded-hosts-hosts).

## Next.js

Nothing Next-specific is needed beyond two settings. `slicetest init` writes both when `package.json` has `build` and `start` scripts:

```yaml
app:
  build: npm run build   # `next start` serves the last build; without this, scenarios can pass against old code
  command: npm start     # next start reads $PORT
  env: { PORT: "{{app.port}}", DATABASE_URL: "{{db.url}}" }
```

- **Server actions** are ordinary form posts when JavaScript is off. Request the page, then `submit:` the button; the action id and bound arguments travel in hidden inputs, so scenarios keep working when a build changes the ids.
- **Route handlers and pages** are plain HTTP: `request: GET /api/...` and `text: { $contains: ... }`. React may put `<!-- -->` between adjacent text nodes, so match on a word rather than on `75%` built from two values.
- **Rows inserted by migrations** (seed data in an Atlas or Prisma migration) are truncated before every scenario, like everything else. Create what a scenario needs with `make`, or move shared rows to `db.seed`.

## Examples

`examples/` has a Node app (`node:http` + `pg`), a Python app (`http.server` + `psycopg`) and a [Spring Boot app](examples/spring-boot-api/README.md) (Java 21, Maven, JDBC) with the same API. **The same scenario files (`polls.test.ts` and `polls.scenario.yaml`) run against all three**:

```sh
npm test            # unit tests + both example apps
npm run test:dist   # the built package, and the CLI (record, session, mcp) with examples/slicetest.config.yaml
npm run test:spring # the same scenarios against the Spring Boot app (needs JDK 21 and Maven)
node dist/cli.js --config examples/slicetest.python.config.yaml   # the YAML scenarios against the Python app (needs its .venv)
npm run test:stacks # `slicetest init` to a passing run on real Django, Rails, Laravel, FastAPI, Go, … projects (needs their toolchains; name the ones you have: `npm run test:stacks -- django-stock go`)
```

Measurements, each with its raw data and its limits: [examples/comparison](examples/comparison/README.md) (the same checks with JUnit + Testcontainers + WireMock), [examples/agent-loop](examples/agent-loop/README.md) (the `session` loop) and [examples/scale](examples/scale/README.md) (resets and runs as the schema and the suite grow, with scheduled regression checks on Linux and Windows).

## Using a coding agent

An agent that changes a backend can check the change the way it would check a web page in a browser: run it and look at what happened. The loop is [`npx slicetest session`](#try-a-change-against-the-running-app-npx-slicetest-session):

1. `session start` once; the app, database and stubs keep running (no Docker needed where PostgreSQL is installed).
2. `session request POST /polls --json '…'` and read the whole report: the response, the rows written, the stub calls, the SQL, the app's output. A stray row in another table, a service called twice or `×20` on one query shape shows there before any test is written.
3. Fix the code and send the request again: the session restarts the app on its own when the source changes.
4. `session save <name>`, review the expectations against the requirement, and run `npx slicetest <name>`.

The checks come from outside the app, so an agent can't pass them by mocking the app's internals. They don't say whether the expected values are right, though: [what a report shows and doesn't](docs/guarantees.md#slicetest-session-reports).

[`examples/agent-loop`](examples/agent-loop/README.md) runs that loop on a mistaken change (a stray vote and a second Slack call) and measures one check by a session request against one by a run, for the Node, Python and Spring apps, with Docker and without.

**Skill.** [`.claude/skills/slicetest-write-tests`](.claude/skills/slicetest-write-tests/SKILL.md) teaches Claude Code (or any agent that reads skills) the session loop and how to write scenarios. Copy it into your project's `.claude/skills/`. A CLI and a skill cost an agent fewer tokens than an MCP server's tool definitions, so this is the main way in.

**MCP.** `npx slicetest mcp` serves the same commands as MCP tools over stdio: `session_start`, `session_request`, `session_stub`, `session_make`, `session_db`, `session_reset`, `session_save`, `session_status` and `session_stop`. They run the same code as the CLI and return the same text (`format: "json"` for structured data, the same JSON as `--format json`). It needs the MCP SDK, an optional peer dependency:

```sh
npm i -D @modelcontextprotocol/sdk
claude mcp add slicetest -- npx slicetest mcp                  # Claude Code, from the project's directory
claude mcp add slicetest -- npx slicetest mcp --config api/slicetest.config.yaml
```

Clients configured with JSON take `{ "mcpServers": { "slicetest": { "command": "npx", "args": ["slicetest", "mcp"] } } }`. The server finds `slicetest.config.yaml` in the directory the client starts it in, or `--config`. MCP clients may start a server with only a few of their environment variables (the SDK's own client passes `PATH`, `HOME` and a handful more), so give `SLICETEST_DB_SERVER`, `SLICETEST_DATABASE_URL` and the like in the client's `env` setting (`claude mcp add -e SLICETEST_DB_SERVER=local slicetest -- npx slicetest mcp`), or put them in the config (`db.server`, `db.url`).

The server treats its caller as less trusted than the person at the terminal:

- `session_db`'s `sql` runs **one read-only query** (`SELECT`, `WITH`, `EXPLAIN`, `SHOW`, …) in a transaction the database keeps read-only. `slicetest mcp --sql off` takes raw SQL away; `--sql write` lets it write.
- `session_save` writes only a `*.scenario.yaml` inside the project (links followed). The CLI's `--out` writes anywhere.
- Arguments are checked against each tool's schema, and a call with an unknown or mistyped one is refused.
- Reports are [redacted](#secrets-in-output-redact), a table is returned 100 rows at a time unless `limit` says otherwise, and an answer over 40,000 characters is cut in the middle.
- Tools carry MCP's `readOnlyHint` / `destructiveHint` annotations, so a client can ask before the ones that change something.

These limit the server's own tools, not the project: the app, its `build` and migration commands run as you, and what the app, stubs and rows say reaches the agent as text it should treat as data. See the [security model](docs/security-model.md#the-mcp-server).

Contributors: see [`AGENTS.md`](AGENTS.md).

## Feedback and contributing

Found a bug, have an idea, or need help? [Open an issue](https://github.com/revo1290/slicetest/issues/new/choose) using the bug report, feature request, or question form. **Japanese and English are welcome.** See [CONTRIBUTING.md](CONTRIBUTING.md) for reporting and contribution guidance.

不具合報告・機能提案・質問を[Issues](https://github.com/revo1290/slicetest/issues/new/choose)で受け付けています。日本語でお気軽に投稿してください。投稿方法は[貢献ガイド](CONTRIBUTING.md)をご覧ください。

Report vulnerabilities privately using the [security policy](SECURITY.md). See the [security model](docs/security-model.md) for what slicetest runs, writes and connects to, and the [code of conduct](CODE_OF_CONDUCT.md) for community expectations.

## Compatibility and releases

A combination is supported to the extent covered by [CI](.github/workflows/ci.yml) on pushes and pull requests. We test selected combinations and the minimum Node.js versions in the table. Use a maintained [Node.js LTS](https://nodejs.org/en/about/previous-releases) line from the table and its latest patch. We review Node.js lines as their release and maintenance status changes, and add Vitest majors, operating systems and database versions after adding CI coverage.

| Component | Tested on pushes and pull requests |
|---|---|
| Node.js and Vitest on Ubuntu | Node **22.22.0** with Vitest **4.1.12** and **5.0.3**, Node **24.7.0** with the lockfile's Vitest, and Node **26.0.0** with the latest Vitest **5.x**. Each job type-checks and builds slicetest using the lockfile, then runs the full Node/Python suite, built-package tests and CLI with its selected Vitest version. The npm ranges are Node `^22.22.0 \|\| ^24.7.0 \|\| ^26.0.0` and Vitest `^4.1.12 \|\| ^5.0.3`. |
| macOS and Windows | Node **24.x** and the lockfile's Vitest. Both run type checking, the unit project and the built-package and CLI tests with `SLICETEST_DB_SERVER=local`. |
| PostgreSQL | **19** (`postgres:19-alpine`) in Docker on Ubuntu, and the source tests against a server of each of **15, 16, 17 and 18** through `db.url`. In local mode, **19** from Homebrew on macOS and the runner's installed PostgreSQL on Windows and in Ubuntu's local-server unit tests (runner major versions can change). |
| MySQL, MariaDB, SQL Server and SQLite | **MySQL 9.7** in Docker on Ubuntu with the lockfile's `mysql2`, and the MySQL scenarios against **MariaDB 10.11** and **11.4** through `db.url`. **SQL Server 2025** (`mcr.microsoft.com/mssql/server:2025-latest`) in Docker on Ubuntu with the lockfile's `mssql`, and the SQL Server scenarios against **2022** and **2025** through `db.url`. **SQLite** via the Node binary's `node:sqlite` in Ubuntu's full suite and in the isolation tests on macOS and Windows. |
| App stacks on Ubuntu | Node and Python examples above. Separate Node **24.x** jobs cover the Spring Boot example and JUnit comparison (Java 21, Maven), and test `slicetest init` through a passing run with the packed package on Express with SQL or Prisma, FastAPI with Alembic/PostgreSQL or SQLite, Flask with SQLite, Django with SQLite or PostgreSQL, Rails, Laravel, Go with pgx, ASP.NET Core without a database, and ASP.NET Core with EF Core and FastAPI with SQLAlchemy (pymssql) on SQL Server (the image's license accepted in the project's `compose.yaml`). Laravel and Django on SQL Server need Microsoft's ODBC Driver 18, whose license CI doesn't accept, so their settings are only checked by the unit tests. |

The Node 24 minimum includes [the SQLite fix for numbered positional parameters](https://nodejs.org/en/blog/release/v24.7.0).

Vitest 4 users of the TypeScript matchers need `skipLibCheck: true`. With declaration checking enabled, TypeScript reports TS2428 because Vitest 4 and 5 declare `Matchers` with different type parameters.

Docker on Ubuntu is the container runtime covered by CI. Podman on macOS has been used by the maintainer. Container-based tests on macOS and Windows, Postgres.app, other MySQL major versions, SQL Server 2019 and earlier, and a MariaDB started from an image (as opposed to a server you give in `db.url`) are outside this CI coverage. Track the [additional database matrix](https://github.com/revo1290/slicetest/issues/15) for other versions.

The [weekly compatibility workflow](.github/workflows/compatibility.yml) runs the Ubuntu Node/Python suite and built-package tests on the latest stable Node.js and the npm `latest` versions of direct runtime and development dependencies, including Vitest, with a freshly resolved dependency tree. It runs on Mondays at 19:23 UTC, on demand, and on pushes that change the workflow. If a scheduled run fails, it opens a GitHub issue linking to the run when no compatibility issue is already open. The weekly results are an early signal for dependency changes. The declared ranges and CI table define support.

**Releases.** Before 1.0, a minor version (`0.N.0`) may change behavior or configuration, and a patch version (`0.N.P`) only fixes bugs. [CHANGELOG.md](CHANGELOG.md) lists every change. [docs/stability.md](docs/stability.md) lists what counts as public (exports, config keys, step kinds, CLI flags and exit codes, MCP tools, and the versioned JSON of `session --format json` and `list --json`), what doesn't, the deprecation policy, and the tests that pin them. A renamed config key keeps working for at least one minor version and prints one warning naming the file and the new key. See the [1.x release lifecycle](docs/api-stability.md). Pin the minor (`"slicetest": "~0.13.0"`) and upgrade on purpose: read the entries between your version and the new one, run `npx slicetest doctor`, and review snapshot diffs instead of running `-u`. A change that can make a passing suite fail (a check that got stricter, a key that was removed) is called out in that version's entry as it is released.

**Verifying a release.** From the release after 0.11.0, each version is published by [`.github/workflows/release.yml`](.github/workflows/release.yml) when the maintainer pushes its tag: on Ubuntu it runs `npm ci`, the typecheck, `npm test` and `npm run test:dist`, packs the build it tested, and publishes that tarball with npm [trusted publishing](https://docs.npmjs.com/trusted-publishers) (no npm token is stored in the repository). A prerelease (`0.12.0-beta.1`) goes to the `next` dist-tag and is marked as a prerelease on GitHub, so `npm install slicetest` doesn't pick it; `npm install slicetest@next` does. 0.11.0 and earlier were published from the maintainer's machine and have neither of the following.

- Provenance: the version's page on npmjs.com shows the commit and the workflow run that built it, and `npm view slicetest@<version> dist.attestations` prints the attestation's URL. In a project that installed slicetest, `npm audit signatures` checks the registry signatures and provenance attestations of every installed package: slicetest should be counted under "verified attestations".
- SBOM: each GitHub release has `slicetest-<version>.cdx.json` (CycloneDX, written by `npm sbom` from `package-lock.json`). It lists the dependency versions the release was tested with; packages used only for developing slicetest carry `cdx:npm:package:development`. Your own install resolves the ranges in `package.json` and can pick newer versions.

Dependabot proposes updates to the npm dependencies and the GitHub Actions every week, the Actions are pinned to commit SHAs, CodeQL analyzes the code and the workflows on every push to `main` and every pull request, and the [OpenSSF Scorecard](https://scorecard.dev/viewer/?uri=github.com/revo1290/slicetest) rates the repository's practices weekly.
