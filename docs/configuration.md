# Configuration and how a run works

[Documentation](README.md) · [README](../README.md)

How slicetest is configured, what it does around each scenario, what it prints when one fails, and every option it accepts. The same options work in `vitest.config.ts` and in `slicetest.config.yaml`.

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

## How a run works

1. **Once per run.** slicetest starts `postgres:19-alpine` (or [the installed PostgreSQL](databases.md#without-docker-postgresql-installed-on-the-machine) when there is no container runtime) and migrates a template database. Locally, the container is kept running and the migrated template is cached by the contents of your migrations, so the next run with unchanged migrations skips both steps (see `db.reuse`).
2. **Once per worker.** It clones the template into the worker's own database.
3. **Once per test file.** It starts the stub servers, your `services` and your app (services that name `{{app.url}}` after the app). A browser, for [browser scenarios](browser.md), starts with the first scenario that asks for a page.
4. **Before each scenario.** It empties every table except migration bookkeeping tables (`atlas_schema_revisions`, `_prisma_migrations`, `alembic_version`, `django_migrations`, …), the rows Django's `migrate` writes itself (`django_content_type`, `auth_permission`, `django_site`) and extension-owned tables such as PostGIS's `spatial_ref_sys` (only the tables that hold rows or used their ids are truncated; on Postgres, sequences no column owns are set back to what the migrations left), re-runs the seed, and clears the stubs, cookies and request history. If the app or a service crashed in the previous scenario, or has `restart: scenario`, it is stopped before the reset and started after it.
5. **After each scenario.** The scenario fails if the app or a service crashed (a process that stopped serving connections on its port is given up to 3 s to report its exit, so a slow machine doesn't blame the crash on the next scenario), the app called a stub route you didn't register, or (with `openapi`) any traffic didn't match the spec. With `idle`, it waits for the app's background work to finish before those checks.

Database names are unique per run, so several projects or CI jobs can share one Postgres server via `db.url`.

## What is reset between scenarios, and what isn't

| Reset before every scenario | Kept, unless you configure otherwise |
|---|---|
| Database rows (and the seed is re-applied), stubs, recordings, mail, the auth issuer, cookies and request history, containers that have a `reset` command | The app and `services` processes, so **anything the app holds in memory (caches, singletons, timers) and any background work in flight**; containers without `reset`; files, other stores and processes the app uses |

Resetting the database therefore doesn't put the app back in the same state: an app that caches a query result serves it after the table was emptied, and a write scheduled by one scenario can land in the next. Three settings deal with that, on `app` and on each of `services`:

```yaml
app:
  restart: scenario                 # stop the process before the reset, start it after
  reset: { path: /__test/reset }    # or: an endpoint that makes the app drop its caches and timers
  idle:  { path: /__test/idle }     # and/or: an endpoint that answers 2xx once no background work is left
```

`reset` and `idle` are requests slicetest sends to the app itself, so the app has to serve them: register those endpoints only in test configuration, never in production, since `reset` is an unauthenticated call that wipes state. `restart` costs a process start per scenario, which counts toward the test timeout, and the first scenario of a file restarts the app started moments before.

Which one covers what, the order of everything that happens around a scenario, and what stays your job (files, workers, queues) is in [State between scenarios, and running in parallel](state-isolation.md).

## When a scenario fails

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

For a call no route answered, slicetest names the route it came closest to and the first thing that differed: the method, a path off by a trailing slash, letter case or a base-URL prefix (`/api/v1/charges` against `/v1/charges`), a missing header, or the JSON field and value (`json.items.0.sku: expected "a", got "b"`), the GraphQL operation or variables, or a `once()` route that was already used. Only this scenario's app output is shown. The database section is a diff against the state right after the reset and seed. Requests that never got a response (for example because the app crashed) appear as `failed`, and one still waiting when the scenario timed out as `no answer yet`; the app's exit is then waited for, and its last lines from before the scenario are shown too, since an app that stopped right after its readiness check printed why before the scenario began.

## Secrets in output: `redact`

Output can end up in CI logs, pull request annotations, a coding agent's context or a committed file, so credentials are shown as `[redacted]` in the failure output and assertion messages, the GitHub Actions and Azure Pipelines annotations and summaries, the Code Quality report, `trace()`, sequence diagrams, `session` and MCP reports, and recordings. A name in brackets counts too: `user[password]` is hidden as `password` is. Scenarios still compare the real values; when two hidden values differ, the diff says `[redacted: actual]` and `[redacted: expected]`.

Hidden by default: values under credential names (`password`, `token`, `access_token`, `client_secret`, `api_key`, `private_key`, signatures, …) and names that end in a password, token, secret or secret, private or API key (`DB_PASSWORD`, `github_token`, `privateToken`, `aws_secret_access_key`; not a page cursor such as `next_page_token`) in JSON, forms (multipart too), queries, rows and log lines; the `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key` and `x-auth-token` headers; and, wherever they appear, JWTs, `Bearer` / `Basic` credentials and the password in a URL. Add what only your app knows about:

```yaml
redact:
  keys: [ssn, card_number]         # JSON, form, query and column names
  headers: [x-internal-key]
  columns: [users.email, "*.ssn"]  # database columns; *. for every table
  patterns: ['sk_live_\w+']       # regular expressions, hidden anywhere
  # defaults: false                # only what is listed above
# redact: false                    # show everything
```

Redaction matches names and shapes, so it can miss secrets: see [what it misses](guarantees.md#redaction).

## Configuration reference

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
| `app.restart` | `"never"` | `"scenario"`: stop the process before each scenario's reset and start it after, so nothing in its memory survives. Also on `services`. See [state between scenarios](state-isolation.md). |
| `app.reset` | none | `{ path, method?, timeout? }`: an endpoint the app serves to drop its in-process state, called (`POST` by default) after the reset and before each scenario. `path` is a path on the app, `method` one of GET / POST / PUT / PATCH / DELETE / HEAD. Redirects aren't followed and a status of 300 or more fails the scenario. Also on `services`. |
| `app.idle` | none | `{ path, method?, timeout? }`: an endpoint that answers 2xx once the app has no background work left, polled (`GET`) after each scenario for up to `timeout` (5000 ms, at most 600000) or the time the test's own timeout leaves. If it's still busy, the scenario fails and the process is restarted. Also on `services`. |
| `app.scope` | `"file"` | `"worker"`: start the app (and stubs, services) once per Vitest worker and keep it for all of that worker's test files, for apps that start slowly. Sets Vitest's `isolate: false`. |
| `db.engine` | `postgres`, or `mysql` / `mssql` for a `mysql://` / `sqlserver://` URL | `postgres`, `mysql` (see [MySQL](databases.md#mysql)), `mssql` (see [SQL Server](databases.md#sql-server)) or `sqlite` (see [SQLite](databases.md#sqlite)). |
| `db.acceptEula` | `false` | `true` accepts the Microsoft SQL Server EULA for the container slicetest starts with `db.engine: mssql`; the image doesn't start without it. Not needed with `db.url`. |
| `db.migrate` | none | `{ atlas: { dir } }`, `{ sql: "file-or-dir" }` or `{ command, inputs?, env? }`. A `sql` directory is applied in name order with version numbers compared as numbers (`V2__` before `V10__`), leaving out rollbacks: `*.down.sql` (golang-migrate, sqlx, Diesel), Flyway undo files (`U2__…`) and the down section of goose (`-- +goose Down`) and dbmate (`-- migrate:down`) files. The command gets `DATABASE_URL`, and both it and `env` may use the `{{db.*}}` placeholders, for tools that read other variables: `{ command: "php artisan migrate --force", env: { DB_HOST: "{{db.host}}", DB_DATABASE: "{{db.name}}" } }`, `{ command: "dotnet ef database update --connection \"{{db.adoNet}}\"" }`. |
| `db.seed` | none | A file, or a list of files run in that order, re-run after every reset: SQL, or YAML / JSON rows per table (`plans: [{ id: 1, name: free }]`), inserted with the engine's own quoting, so one seed serves Postgres, MySQL and SQLite. After rows with explicit ids, Postgres sequences are moved past them so the app's next insert doesn't collide (MySQL and SQLite do that themselves). |
| `db.schemas` | `["public"]` (`["dbo"]` on SQL Server) | Schemas whose tables are reset. |
| `db.keep` | `[]` | Extra tables (`name` or `schema.name`) never truncated, and on Postgres sequences no column owns never set back. |
| `db.ignoreChanges` | `[]` | Columns (`updated_at`, `orders.synced_at`) and tables (`sessions.*`) left out of `db.changes()`, `trace()` and the failure output. |
| `db.factory` | `{ epoch: "2026-01-01" }` | Where `db.make` starts counting the dates it fills in (a required `timestamp` or `date` column without a default). `epoch: now` counts from the moment of the call, so a made `updated_at` comes after a `created_at` the database filled with `DEFAULT now()`; the values then differ from run to run. A date (`"2026-06-01"`, `"2026-06-01T09:00:00Z"`, UTC unless it names a zone) moves the fixed start. See [`db.make()`](api.md#dbmake-rows-generated-from-the-schema). |
| `db.neon` | `false` | For Neon's serverless driver over HTTP: `{{db.url}}` is a Neon-style URL and slicetest answers the driver's queries from the test database ([Neon](frameworks.md#neon-and-vercel-postgres)). |
| `db.queries` | `false` | Point the app at a proxy that records its SQL (Postgres, MySQL), for [`db.queries()`](api.md#dbqueries-the-sql-the-app-ran). |
| `db.url` | `$SLICETEST_DATABASE_URL`, else a container | Use an existing Postgres server (e.g. a CI service container) instead of Testcontainers. |
| `db.image` | `postgres:19-alpine` / `mysql:9.7` / `mcr.microsoft.com/mssql/server:2025-latest` | |
| `db.server` | `$SLICETEST_DB_SERVER`, else `auto` | How to start the server when there's no `db.url`: `auto` (a container, else [PostgreSQL installed on the machine](databases.md#without-docker-postgresql-installed-on-the-machine) when no container runtime answers), `container`, or `local` (Postgres only). The variable is ignored by MySQL, SQL Server and SQLite projects. |
| `db.reuse` | on, unless `CI` is set or `db.url` is given | Keep the container between runs and cache the migrated template. The cache key is the migration files' contents; for `{ command }`, list what it reads in `inputs: ["prisma/migrations"]`, or it migrates every run. Databases left by killed runs are dropped after a day. Remove the container (`docker rm -f` / `podman rm -f`) to start clean; for the installed PostgreSQL, the cluster and its server stay in the temp directory instead (see [Without Docker](databases.md#without-docker-postgresql-installed-on-the-machine)). |
| `containers` | `{}` | Dependencies as containers: `{ name: { image, port, env?, command?, ready?: { log }, reset? } }`. See [Containers](api.md#containers-redis-search-s3-and-other-dependencies). |
| `mail` | `false` | Start an SMTP server at `{{mail.host}}` / `{{mail.port}}` and collect the app's mail. See [Mail](api.md#mail-catch-what-the-app-sends). |
| `auth` | `false` | `true` or `{ audience, claims }`: an OpenID Connect issuer at `{{auth.issuer}}` (JWKS at `{{auth.jwks}}`) whose tokens scenarios mint with `auth.token()`. See [Auth](api.md#auth-an-openid-issuer-and-test-tokens). |
| `services` | `{}` | Other processes: `{ name: { command, build?, env?, cwd?, ready?, readyTimeout?, restart?, reset?, idle? } }`, each key as on `app` (no `scope`: services share the app's). Without `ready` a service is not waited for. They start before the app, in order, except a service whose `command` or `env` names `{{app.url}}` or `{{app.port}}` (a frontend that forwards to the API): it starts after the app, and the app then keeps its port when it restarts. |
| `browser` | `{ url: "{{app.url}}", name: "chromium", headless: true }` | The page of [browser scenarios](browser.md) (`slicetest/browser`, needs `playwright`): `url` is where `page.goto("/")` goes (`"{{service.web}}"` for a frontend among `services`), `name` is `chromium`, `firefox` or `webkit`, `headless: false` shows the window (`SLICETEST_HEADED=1` for one run), and `screenshots` is where a failed scenario's screenshot goes (default `node_modules/.cache/slicetest/screenshots`; `false` for none). |
| `redact` | built-in credential names | `{ keys?, headers?, columns?, patterns?, defaults? }`: what is hidden from output, reports, recordings and saved scenarios besides the built-in names, headers and token shapes; `false` shows everything. See [Secrets in output](#secrets-in-output-redact). |
| `offline` | `false` | Refuse the app's HTTP(S) calls to hosts no stub intercepts, and fail the scenario naming them. |
| `network` | from the environment | `{ proxy?, noProxy?, ca? }` for a company network: the upstream proxy for hosts no stub answers and for recording (`http://user:password@host:port`, sent as Basic; `false` to connect directly; default `HTTPS_PROXY` / `HTTP_PROXY`), the hosts reached without it (default `NO_PROXY`), and CA files (PEM or DER) trusted on top of those found on the machine. PAC files, NTLM / Kerberos and SOCKS aren't supported. See [Corporate networks](corporate-network.md). |
| `strictStubs` | `false` | Fail a scenario that registered a stub route the app never called, so a test can't pass without reaching the code it set up for. Exempt a route with `.optional()` (YAML `optional: true`). Unused routes are listed in the failure output either way. |
| `workers` | Vitest's default | Most Vitest workers (`maxWorkers`). Each has its own app and database. |
| `timeout` | `5000` | How long a scenario may run, in ms (Vitest's `testTimeout`), unless the scenario sets its own `timeout`. `npx slicetest --timeout <ms>` overrides it for one run; a `testTimeout` in your own Vitest config takes precedence. Every wait (`within`, `log`, `mail`) and `restart: scenario`'s boot count toward it. |
| `stubs` | `[]` | Names of stubbed services, or `{ name, openapi?, grpc?, autoReply?, upstream?, recordings?, hosts? }`: check calls against the provider's spec, answer from it, [replay recordings](stubs-and-contracts.md#recording-a-real-service) of the real service, or answer for [hard-coded hosts](stubs-and-contracts.md#hard-coded-hosts-hosts). `grpc: { proto, include? }` makes it a [gRPC](stubs-and-contracts.md#grpc-stubs-the-apps-own-grpc-api-and-proto-contracts) server checked against those `.proto` files (not together with `openapi`). |
| `openapi` | none | The app's OpenAPI 3 spec, or `{ spec, minCoverage, report }`, or `{ fromApp: "/v3/api-docs" }` for a spec the running app serves (springdoc, FastAPI's `/openapi.json`, NestJS). Every response must match it; the run ends with a coverage summary (`report: full` lists every operation instead; the HTML report and the CI job summary always do). |
| `grpc` | none | The app's own gRPC API: `{ proto, include?, separatePort?, minCoverage? }`. Scenarios call it with `grpc.call()` (YAML `grpc:` steps), on `{{app.port}}`, or on `{{app.grpcPort}}` with `separatePort: true`; replies are checked against the files and the run ends with method coverage. See [gRPC](stubs-and-contracts.md#grpc-stubs-the-apps-own-grpc-api-and-proto-contracts). |
| `http` | `{}` | Defaults for every request to the app: `headers`, `query`, `follow` (follow redirects instead of returning the 3xx response; `false`) and `timeout` (ms the app has to answer before the request fails, naming it, instead of the whole scenario timing out). A request's own options take precedence. |
| `include` | `["**/*.scenario.{yaml,yml}"]` | `npx slicetest` only (Vitest ignores it): globs of the scenario files a run picks up, relative to the config file. |

The config is validated up front: a missing `app.command`, an ambiguous `db.migrate`, a duplicate stub name or a key the schema doesn't list, at any level (`openapi.mincoverage`, `app.ready.timeout`), fails with a message that names the key, and the one it probably meant, instead of a timeout or a setting silently ignored.
