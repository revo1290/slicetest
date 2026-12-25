# Databases and platforms

[Documentation](README.md) · [README](../README.md)

slicetest starts Postgres in Docker or Podman by default. This page covers running without a container runtime, the other engines (MySQL and MariaDB, SQL Server, SQLite), and what differs on macOS, Linux and Windows. For a server you already run, set `db.url` or `SLICETEST_DATABASE_URL` ([configuration reference](configuration.md#configuration-reference)).

## Without Docker: PostgreSQL installed on the machine

Where no container runtime answers (a coding agent's cloud sandbox, a Windows laptop, a machine without Docker), slicetest starts PostgreSQL from binaries installed on the machine instead, with nothing to configure: the same migrated template, clones and resets, on a throwaway cluster in the system temp directory. Where a container runtime answers, nothing changes. It looks on `PATH`, then asks `pg_config --bindir`, then looks where packages and installers put each version: `/usr/lib/postgresql/*/bin` (Debian, Ubuntu), `/usr/pgsql-*/bin` (PGDG RPMs), Homebrew's `postgresql@*`, Postgres.app, and `Program Files\PostgreSQL\*\bin` (the Windows installer). With several versions, it takes the one `db.image` names (`postgres:19-alpine` → 19), else the newest; `doctor` warns when the version differs from the image, or when the image adds extensions (pgvector, PostGIS) the installed server may not have.

- `db.server: local` (or `SLICETEST_DB_SERVER=local` for a whole CI job) always uses the installed PostgreSQL, `container` always a container; the default `auto` is the container, else the installed server. Postgres only: MySQL and SQL Server still need a container or `db.url`.
- The cluster doesn't wait for the disk (`fsync`, `synchronous_commit` and `full_page_writes` off, `initdb --no-sync`): it is thrown away, so the same choice is made as for SQLite. It listens on `127.0.0.1` only, with `trust` authentication for the `postgres` superuser, and is created with `--no-locale` (C collation: `ORDER BY` on text sorts by byte, where the `postgres` image sorts by `en_US.utf8`).
- PostgreSQL refuses to run as root, which is how many sandboxes and containers run. Then the server runs as the existing `postgres` user, else `nobody`; no user is created.
- With `db.reuse` (on, locally), the cluster and its cached templates stay in the temp directory (`slicetest-pg<major>-<hash>`) and the server is left running between runs, as a reused container is; a run with unchanged migrations then starts nothing. To start clean: `pg_ctl stop -D <that directory>/data` and remove the directory. Without `reuse` (in CI), each run makes its own cluster and removes it at the end, also when the run is killed without running its handlers (a small `node` process stops it with `pg_ctl` and removes the directory, as it does for apps and containers).

## MySQL

Set `db: { engine: "mysql" }` (or give a `mysql://` URL) and install the driver:

```sh
npm i -D mysql2 @testcontainers/mysql   # the second is only needed without db.url
```

`mysql2` 3.26 and later won't fetch the server's RSA key over plain TCP unless told to (see the [mysql2 advisory](https://github.com/sidorares/node-mysql2/security/advisories/GHSA-cc6q-ch5m-cffx)). slicetest allows it only for a `db.url` on this machine (`localhost`, `127.x.x.x`, `::1`), which is where the container it starts answers. For a MySQL server elsewhere, connect over TLS or add `?allowPublicKeyRetrieval=true` to `db.url` yourself; a URL that already sets `ssl`, `allowPublicKeyRetrieval` or `serverPublicKey` is left as it is.

**MariaDB** answers the same protocol, and slicetest runs the MySQL scenarios against it through `db.url` (`mysql://root:pw@127.0.0.1:3306`, with `db.engine: mysql`); CI runs the fixture and reset tests on MariaDB 10.11 and 11.4, as well as MySQL 8.0 and 8.4. Through a container, `db.image: mariadb:11.4` starts the image with the same `MYSQL_*` variables the MySQL image reads; that route isn't covered by CI, so run `slicetest doctor` first. The driver tells the two apart by the version the server reports.

Everything works the same: `mysql:9.7` in a container, a migrated template cloned per worker (tables, foreign keys, views and triggers; stored routines are not copied), a `TRUNCATE` reset that only touches tables that were written to, and `db.*` helpers whose rows look like Postgres's (`BOOLEAN` as `true`/`false`, `BIGINT` ids as numbers, `DATETIME` in UTC). Only the SQL you write yourself differs: `?` placeholders in `db.query` and YAML `sql` steps. `db.schemas` defaults to the database in the URL. `SLICETEST_DATABASE_URL` is only used by projects on the same engine as its scheme, so a CI job can provide one Postgres server while a MySQL project starts its own container.

## SQL Server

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

The URL names the database in its query, as Go's go-mssqldb and Atlas read it: `sqlserver://sa:password@127.0.0.1:1433?database=app` (no database means `master`; `?encrypt=true` turns TLS on, which slicetest's own connection leaves off). Most apps take another form: `{{db.adoNet}}` is `Server=host,port;Database=…;User Id=…;Password=…;TrustServerCertificate=True` for .NET and the `mssql` package, and `{{db.jdbcUrl}}` is `jdbc:sqlserver://host:port;databaseName=…;trustServerCertificate=true` with `{{db.user}}` / `{{db.password}}` for Spring. A `db.url` must be a login that can create, back up and restore databases (`sysadmin`, or `dbcreator` with backup rights). Windows CI runs the SQL Server fixture and driver tests against a local SQL Server 2022 Express instance through this URL. See the [Oracle compatibility assessment](oracle-assessment.md) for the decision on Oracle.

What differs from Postgres, and why:

- **Copies of the template.** SQL Server has no template databases (`CREATE DATABASE … AS COPY OF` is Azure SQL only). The migrated template is backed up once, with `BACKUP DATABASE … COPY_ONLY` into the server's default backup directory, and each worker's database is restored from that file: about 0.3 s per worker for a 34-table schema in the trial made when this method was chosen. The file is deleted with its template (SQL Server 2019 and later). Azure SQL Database, which can't back up to disk, isn't supported as `db.url`.
- **Resets.** `TRUNCATE` refuses any table a foreign key references, so tables are emptied with `DELETE`, children before parents, and an identity whose values were used is reseeded with `DBCC CHECKIDENT` so the next row gets its seed again. Tables in a foreign-key cycle are emptied with those constraints switched off and then switched back on as they were (checked, so they stay trusted, unless the schema left them untrusted); a key the schema keeps disabled stays disabled. The app's triggers are switched off while tables are emptied, as `TRUNCATE` skips them: an `AFTER DELETE` trigger can't write rows back, and a table with an `INSTEAD OF DELETE` one (a soft delete) is still emptied. As on Postgres, only tables that hold rows or used their identity are touched, a write another connection hasn't committed is waited for (also with `READ_COMMITTED_SNAPSHOT` on), and a table that references an emptied one is emptied too, even when listed in `db.keep`. `SEQUENCE` objects (EF Core's HiLo) aren't reset.
- **Rows** look like Postgres's: `bit` as `true`/`false`, `bigint` ids as numbers, `uniqueidentifier` in lower case, `datetime2` in UTC. A JavaScript `Date` you pass is sent as `datetime2`, to the millisecond (comparing it with a legacy `datetime` column can miss: that type keeps 1/300 s). `decimal` comes back as a number (the `mssql` driver has no exact form).
- **SQL you write** uses `@p1`, `@p2`, … in `db.query`, the `db.sql` tag and YAML `sql` steps, and `GO` lines split a migration or seed file into batches, as sqlcmd and EF Core's scripts do. `db.schemas` defaults to `["dbo"]`. `db.readOnly` (and the read-only `sql` of `slicetest mcp`) has no read-only transaction to rely on: SQL Server plans the statement with `SHOWPLAN_XML`, which runs nothing, and slicetest runs it, in a transaction it rolls back, only if the plan is one `SELECT` that takes no number from a sequence (`NEXT VALUE FOR`, which a rollback doesn't give back).
- **Not available:** `db.queries` (SQL Server's TDS protocol isn't read), `db.server: local` and `db.neon`. Atlas migrations pass `{{db.url}}` in the form above, but Atlas reads SQL Server only in Atlas Pro and CI doesn't run that route.

CI runs the SQL Server scenarios on `mcr.microsoft.com/mssql/server:2025-latest` in Docker and on SQL Server **2022** and **2025** through `db.url`. Both tags are a single `linux/amd64` image: on Apple silicon the container needs x86-64 emulation, which CI doesn't cover; a server elsewhere through `db.url` avoids it. On a busy machine SQL Server sometimes stops with a fatal error while it starts; slicetest then starts a new container, up to three times, and says so.

## SQLite

Set `db: { engine: "sqlite" }`. There's nothing to install and no container: slicetest uses Node's built-in `node:sqlite`, creates the database files in a temporary directory, migrates a template once and gives each worker a copy (`VACUUM INTO`). Point the app at the file:

```ts
slicetest({
  app: { command: "python app.py", env: { PORT: "{{app.port}}", DATABASE_PATH: "{{db.path}}" } },
  db: { engine: "sqlite", migrate: { sql: "schema.sql" } },
});
```

`{{db.url}}` is `sqlite:////absolute/path.db` (four slashes: SQLAlchemy and dj-database-url read three as a relative path; on Windows `sqlite:///C:/path.db`) and `{{db.path}}` the plain path. The files are in WAL mode, so the app keeps its connection while slicetest resets tables between scenarios (`DELETE` plus resetting `AUTOINCREMENT` counters, foreign keys off for that moment only). The app's triggers on the tables that hold rows are dropped and made again in the same transaction, so that, as with `TRUNCATE`, none of them fires. Full-text (FTS3, FTS4, FTS5) and R-Tree tables are emptied through their module, including FTS tables that index another table's content, which are rebuilt from what that table holds after the reset (a contentless FTS3 or FTS4 table takes no such command, and is dropped and made again); a virtual table from an extension Node's SQLite doesn't have can't be emptied, and fails the reset with `no such module`. slicetest's own connection doesn't wait for the disk on commit (`PRAGMA synchronous = OFF`): the database is thrown away after the run. Your app's connection keeps its own setting. `db.changes()`, `trace()` and every other helper work the same; SQLite has no boolean type, so booleans you insert are stored and read back as `1` / `0`. Migrations with `sql`, `command` or Atlas (`sqlite://` URLs). `db.url`, `db.image` and `SLICETEST_DATABASE_URL` don't apply. With the default `reuse`, the migrated template stays in the system temp directory between runs.

## macOS, Linux and Windows

slicetest works on macOS, Linux and Windows. Windows runners and laptops without a Linux container runtime use [PostgreSQL installed on the machine](#without-docker-postgresql-installed-on-the-machine) (the Windows CI job runs that way, with `SLICETEST_DB_SERVER=local`) or `SLICETEST_DATABASE_URL`. On Windows the app's process tree is stopped with `taskkill /T`, and `app.command` / `db.migrate.command` run through `cmd.exe`. Vitest ends its workers there without letting them run any cleanup, so each worker that starts an app, a service or one of the `containers` also starts a small `node` process that stops what the worker left behind once the worker is gone, and removes its containers with `docker rm -f` (or `podman rm -f`). On macOS and Linux that covers a worker killed with `SIGKILL`, and containers when Ryuk is off (as with Podman).
