# slicetest

[![CI](https://github.com/revo1290/slicetest/actions/workflows/ci.yml/badge.svg)](https://github.com/revo1290/slicetest/actions/workflows/ci.yml) [![CodeQL](https://github.com/revo1290/slicetest/actions/workflows/codeql.yml/badge.svg)](https://github.com/revo1290/slicetest/actions/workflows/codeql.yml) [![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/revo1290/slicetest/badge)](https://scorecard.dev/viewer/?uri=github.com/revo1290/slicetest) [![npm](https://img.shields.io/npm/v/slicetest)](https://www.npmjs.com/package/slicetest) [![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[日本語の README](README.ja.md) · [Getting started](docs/getting-started.md) · [Documentation](docs/README.md) · [Report a bug / 不具合報告](https://github.com/revo1290/slicetest/issues/new/choose) · [Contributing / 貢献ガイド](CONTRIBUTING.md)

slicetest is an end-to-end testing tool for apps written in any language or framework. It starts your app as a real process, points it at a real Postgres (or MySQL, SQL Server, or SQLite) and at stub servers for the services it calls, and resets them between scenarios. One scenario checks the HTTP response, the database rows and the calls to those services:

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

The database isn't mocked and nothing is added to your app: the app only has to read its port, database URL and outbound base URLs from environment variables. Most checks need no browser; for the flows that do, [`slicetest/browser`](docs/browser.md) adds a Playwright `page` to the same scenario, on the same database and stubs. State the app keeps in memory isn't reset by default, so it may need a setting: see [state between scenarios](docs/state-isolation.md).

## Quick start

```sh
npm i -D slicetest vitest   # no package.json (Python, Go, …)? run `npm init -y` first
npx slicetest init --run    # detect the stack, write the config and a first scenario, check, run
npx slicetest --watch       # then edit the app or a scenario, and it runs again
```

The database runs in Docker or Podman, or from PostgreSQL installed on the machine; SQLite needs neither. Next: [Getting started](docs/getting-started.md), and [what `init` detects](#what-slicetest-init-detects).

## Finding missing checks with `--mutate`

A passing run doesn't show whether the scenarios check enough. `--mutate` runs each passing scenario again with one bug at a time in what the app answers, stores and sends, and lists the bugs that no scenario notices. For the scenario at the top of this page, run against the [Node example](examples/node-api/server.mjs) with its Slack text in English, it reports:

```sh
npx slicetest --mutate
```

```
slicetest: the scenarios notice 5 of 9 bugs (55%). They all still pass when the app does this:

POST /polls → 201
  ✗ leaves id out of the response
    check  expect(res.json).toMatchObject({ id: 2 });
  ✗ stores another option_a, option_b in polls
    check  await expect(db).toHaveRow("polls", { option_a: "Dogs", option_b: "Cats" }, 1);
  tried in polls.scenario.ts (creating a poll stores it and notifies Slack)

slack: POST /hook
  ✗ makes the call twice
    check  expect(stub("slack")).toHaveReceivedTimes(1, "POST", "/hook");
  tried in polls.scenario.ts (creating a poll stores it and notifies Slack)
```

So a change that posts to Slack twice for every poll would still pass. Each finding comes with the check that catches it, where one fits on a line, ready to paste.

Mutation testing usually changes the source code, so it needs a tool per language and a rebuild per mutant. `--mutate` changes what crosses the app's boundaries instead, so it works for an app in any language, with the app left running. That run took 2 seconds; the example suite takes 2.1 s without `--mutate` and 3.8 s with it. To check the verdicts, 20 real bugs were written into the example app's source and run against two suites: [all 40 verdicts agreed](examples/mutate-check/README.md), on one small app. It can't tell whether an expected value is right, or find a bug for an input no scenario sends ([what a score means](docs/guarantees.md#--mutate)). [How it works, and `--min-score` for CI](docs/cli.md#finding-missing-checks-npx-slicetest---mutate).

## Why, and when not to use it

A browser test against a running system is the closest check to what users do, but it is hard to keep running. It needs a backend, a database with known rows and the third-party services the app calls, every test has to start from the same state, a failure has to be traced through logs and tables, and each test is slow. Most of that cost is the environment, not the browser. slicetest provides the environment (starting the app, a database per worker, stubs for services you don't own, the reset between scenarios, and failure output with the response, the rows that changed, the stub calls and the app's output) and two ways to drive the app in it:

- **HTTP scenarios** (`scenario` from `slicetest`, or YAML): the request a page would send, then the response, the rows and the outbound calls. Fast enough to carry most checks: a median of 27 ms per scenario in [examples/browser-vs-api](examples/browser-vs-api/README.md).
- **Browser scenarios** ([`slicetest/browser`](docs/browser.md)): a Playwright page through the app or its frontend, with the same `db` and `stub` checks. For the main flows through the screens: 162 ms per scenario in the same measurement, plus starting the browser once per file.

slicetest doesn't replace unit tests. It treats the app as a black box, so a scenario can only change what is outside the app's process (rows, stub replies, requests, the page). It can't replace the app's clock, a feature flag read at start-up, or a dependency inside it, and it can't make the database fail in the middle of a transaction. Logic with many branches, and failures inside the app, are cheaper and more precise to test in the app's own language, where you choose what to replace. Frameworks that run the app in-process against a real database ([Spring Boot](https://docs.spring.io/spring-boot/reference/testing/index.html) with [Testcontainers](https://docs.spring.io/spring-boot/reference/testing/testcontainers.html), Django's `TestCase`, Rails' request specs) give that control together with real SQL, for one language. None of this is unique to slicetest ([Playwright has API testing](https://playwright.dev/docs/api-testing); [WireMock](https://wiremock.org/docs/simulating-faults/) stubs HTTP services and simulates faults). It bundles the environment you would otherwise assemble for each project, the same way for every language.

The table compares, for each approach, what is replaced, what it is strong at and where it stops.

| Approach | What it replaces | Strong at | Limits |
|---|---|---|---|
| Unit tests | Whatever you choose | Logic, branches, failures inside the app, the clock | Wiring, real SQL and the app as built need a separate check |
| In-process tests with a real DB (framework test support) | Whatever you choose, except the database | The same control, with real SQL | One language; starting, resetting and diagnosing are yours to build |
| slicetest, HTTP scenarios | Only services you don't own (stubs) | The built app as it starts in production, its SQL and outbound calls, in one scenario, for any language | Can't reach inside the app |
| slicetest, browser scenarios | The same | What users do through the pages, on the same environment | About six times slower per scenario than HTTP in the measurement above |
| Browser E2E against a shared environment | Nothing | The real system | Environment, test data, flaky dependencies, diagnosis |

What slicetest keeps real: the HTTP server, the SQL and the migrations, and with `slicetest/browser` the pages. What it replaces: services you don't own, with stubs. With OpenAPI specs it also checks that your stubs' replies could come from the real service, within what the spec documents ([what each check does and doesn't guarantee](docs/guarantees.md)).

Whether to adopt it depends on your situation:

| Team or use | Suggestion |
|---|---|
| Browser E2E that is too slow or too flaky to keep running | Move most checks to HTTP scenarios and keep pages for the main flows, both on slicetest's environment |
| No test setup for the API, the DB and external calls | Try it on a small part first |
| Several languages, and you want one way to test all of them | A relatively strong candidate |
| Failures take long to investigate in logs and the DB | Worth measuring what the combined output saves |
| Spring (or similar) integration tests that already run stably | Don't plan to replace them; measure what slicetest would add |
| Many branches of internal logic, or failures inside the app to cover | Unit tests (with a real DB where the SQL matters) |
| A real identity provider or external API | A check against the real service, alongside |

It hasn't been measured whether slicetest is faster than other setups, cheaper to maintain, or stable over long use on real projects. The one comparison with another setup made so far (the same nine checks on a Spring Boot app, written with JUnit + Testcontainers + WireMock and with slicetest; run times, flaky runs, injected faults, and what each failure shows) is in [examples/comparison](examples/comparison/README.md), with its limits: one machine, one small app, both suites by one author. The speeds below are narrow measurements, each with its conditions.

The database is reset between scenarios with `TRUNCATE ... RESTART IDENTITY CASCADE` over the tables that hold rows or used their ids, and the app keeps its connections, so this works with any driver or ORM.

In a trial made when this method was chosen (one table, 20 runs, median, a Postgres container on a laptop) the reset took 1.5 ms; dropping and re-creating the database took about 130 ms and crashed some apps when their pooled connections were cut. Those two times are for the reset step alone, not for a test run. With the table list read at every reset (three small tables, 300 resets) it took 2.0 ms. On a generated schema of 500 tables, a reset after a scenario that wrote one table that nothing references took 21 ms in a `postgres:19-alpine` container, and a run of 200 such scenarios on 4 workers 10 s; a scenario that writes a table every other table references empties them all, about 300 ms with 500 tables ([examples/scale](examples/scale/README.md), one machine, with its limits).

**Of the app's own state, only what is in the database is reset by default**: whatever the app keeps in memory or does in the background survives into the next scenario unless you say otherwise ([state between scenarios](docs/state-isolation.md)).

## What `slicetest init` detects

`init` without `--run` only writes the files. When `doctor` finds something to fix, `init --run` stops and says what; when the first run fails, the config stays and the output says why. A walk-through from an empty project to a scenario of your own is in [Getting started](docs/getting-started.md).

`init` recognises:

- **Apps:** Node (`npm start`, or Bun, pnpm or Yarn from the lockfile), Deno, Phoenix, Django, FastAPI, Flask, Rails, Laravel, Symfony, plain PHP, Spring Boot, ASP.NET Core, Go (the main package at the root or in `cmd/<name>`) and Rust. Go and Rust apps are compiled once before the workers start. A FastAPI or Flask app outside the usual file is found by where it is made (`flask --app main run`, `uvicorn app.main:app`).
- **Migrations:** Atlas, Prisma, Alembic, Django, Rails, Laravel, Doctrine, EF Core, Ecto, Drizzle, Knex and plain SQL (golang-migrate, goose, sqlx, Diesel and dbmate layouts in `migrations/`, `db/migrations/` or `sql/migrations/`). A Prisma schema that reads `directUrl` or `shadowDatabaseUrl` gets the test database in those variables too, for the app and for `prisma migrate`.
- **An API spec:** `openapi.yaml`.
- **Compose services** (`compose.yaml` / `docker-compose.yml`): the database service sets `db.image`, and `db.engine: mysql` for MySQL or MariaDB or `db.engine: mssql` for SQL Server. Redis, Valkey, Mongo, Elasticsearch, MinIO, RabbitMQ and other services with a port become [`containers`](docs/api.md#containers-redis-search-s3-and-other-dependencies), with a reset command where one is known and the usual variable (`REDIS_URL`, `S3_ENDPOINT`, …) passed to the app. A mail catcher there (Mailpit, MailHog, MailDev, smtp4dev, …) or a mail library turns on [`mail`](docs/api.md#mail-catch-what-the-app-sends).
- **SQL Server** is also picked up from EF Core's `Microsoft.EntityFrameworkCore.SqlServer`, Spring's `mssql-jdbc`, `pymssql`, `mssql-django` or Laravel's `DB_CONNECTION=sqlsrv`, and Laravel, SQLAlchemy and Django get SQL Server's connection settings. `init` writes `acceptEula: true` only when the compose service already sets `ACCEPT_EULA=Y`; otherwise accepting the license is up to you.
- **SQLite** is picked up from Prisma's provider, Rails' `database.yml`, Django's settings or a SQLite driver, with `DATABASE_URL` in the form the framework reads (`file:…`, `sqlite3:…`).
- **Third-party API URLs** in `.env.example` (`STRIPE_API_BASE=https://api.stripe.com`) become stubs [recorded from that service](docs/stubs-and-contracts.md#recording-a-real-service), with the variable pointed at the stub. Local addresses, databases and your own URLs are left alone.
- **Token issuer settings** in `.env.example` (`OIDC_ISSUER`, `AUTH0_DOMAIN`, `JWKS_URL`, `JWT_AUDIENCE`, …) turn on [`auth`](docs/api.md#auth-an-openid-issuer-and-test-tokens) and point at slicetest's issuer instead of becoming stubs.
- **SDKs:** Stripe, Anthropic, OpenAI, Gemini, Resend, SendGrid, Slack, GitHub, Twilio and Vercel Blob get a stub on their API's host.

A Django project whose settings name their own database gets a `slicetest_settings.py` that swaps in the test database, so neither `migrate` nor the app can reach yours (settings that read `DATABASE_URL` are left alone). SQLAlchemy projects on psycopg 3, asyncpg or PyMySQL get a `DATABASE_URL` that names the driver. Every guess is listed as a comment in the config. Which of these are run for real, rather than only detected, is in [Compatibility](#compatibility-and-releases).

## Features

- **HTTP, database and outbound calls.** Assert on the HTTP response, the rows in the real database and the calls to third-party APIs in the same test, in any language the app is written in.
- **`--mutate`.** `npx slicetest --mutate` puts one bug at a time into the app's answers, rows and outbound calls and lists those no scenario notices, with the checks to add. [Details](docs/cli.md#finding-missing-checks-npx-slicetest---mutate).
- **Browser scenarios.** `import { scenario } from "slicetest/browser"` adds a Playwright `page`: drive the app or its frontend (one of `services`, given `{{app.url}}`), then check the rows and the stub calls behind the page. Each scenario gets a fresh browser context; a failure prints the page's address, its requests and console errors, and saves a screenshot. [Browser scenarios](docs/browser.md)
- **`db.changes()`**: a diff of every row the scenario inserted, updated or deleted. `toEqual` on it catches writes you didn't expect.
- **Stubs checked against the provider's spec.** Give a stub the provider's OpenAPI spec, and a canned reply that contradicts what the spec documents (a status or body the real service doesn't list) fails the test. The spec has to be right and complete for this to mean much. The run also lists which of the provider's operations the app depends on, flagging deprecated ones.
- **Snapshots of a scenario.** `expect(await trace()).toMatchSnapshot()` pins the responses, the outbound calls and the database changes in one reviewable file, with dates and UUIDs masked.
- **Recording and replay.** Point a stub at the real API with `SLICETEST_RECORD=1`, or import a HAR file saved from the browser, commit the YAML it writes, and later runs are offline and deterministic. A replay is the service as it was when recorded: re-record now and then to notice changes.
- **OpenAPI coverage** of your own API: which documented responses (operation and status) some scenario produced, across all scenarios. It isn't code or business-rule coverage. `slicetest gen --uncovered` scaffolds scenarios for what's missing.
- **`slicetest session`.** `npx slicetest session` keeps the app, database and stubs running; each `session request` reports the response, the rows written, the stub calls, the SQL and the app's output for that request alone, and `session save` turns the requests into a scenario.
- **`slicetest record`.** `npx slicetest record` puts a proxy in front of the app: click through a flow, press Enter, and get a replayable YAML scenario with the stubs' answers, the responses, captured ids and the database changes. Send requests to the printed proxy URL.
- **GitHub Actions.** On GitHub Actions, failing YAML steps are annotated in the pull request on the line that failed, and the job summary shows the OpenAPI coverage table and a sequence diagram of each failed scenario.
- **GitLab CI and Azure Pipelines.** `--code-quality` writes a report that puts failures on their lines in a GitLab merge request, and on Azure Pipelines they are logged with file and line. [Setup](docs/cli.md#on-gitlab-ci).
- **Sequence diagrams.** `--diagrams docs/flows` writes a Mermaid sequence diagram of every scenario (app, stubs, mail, database), regenerated from what happened on each run.
- **HTML report.** `--report out/report` writes one HTML file: every scenario with its calls to the app and the stubs in time order, the bodies, the rows it changed and, for a failure, the message and the output slicetest printed. [Details](docs/api.md#html-report-of-a-run---trace-and---report).
- **Concurrent requests.** `http.concurrently(10, ...)` and `toHaveStatuses({ 201: 1, 409: 9 })` turn "what if two people click at once" into a test against the real database.
- **Mail.** `mail: true` catches the app's SMTP traffic in-process, decoded, with the links pulled out, so a sign-up test can follow the confirmation link.
- **Token verification.** `auth: true` gives the app an OpenID issuer with a JWKS, so JWT checks stay on in tests, and scenarios mint tokens with any claims, including expired or foreign-signed ones.
- **Signed webhooks.** Stripe, GitHub, Slack, Shopify, Standard Webhooks and other providers' signatures, plus forged and replayed deliveries, so signature checks are tested instead of bypassed.
- **Fault injection.** Stubs can fail the first calls, drop connections or add latency, from a seed the failure output prints, so a resilience test that fails once fails again on demand.
- **GraphQL.** Stubs answer by operation name and variables rather than by path, and `toHaveGraphQLData()` fails on the `errors` a GraphQL server returns with status 200.
- **gRPC.** Give a stub the provider's `.proto` files and it is a gRPC server, with unary and server-streaming replies, error statuses and chaos; give the config your own and scenarios call the app with `grpc.call()`. Every message is checked against the files, an unmatched call names the closest method and the first differing field, and the run ends with method coverage.
- **Form submission.** `http.submit()` presses a button on a server-rendered page, hidden fields included, so CSRF tokens and Next.js server actions work without knowing their internals.
- **Hard-coded hosts.** `hosts: [api.github.com]` catches calls to URLs written in the code or built into a framework, over HTTPS, from Node, Python, Go, Ruby or the JVM, with no change to the app. Redirects to those hosts are followed to the stub, so OAuth logins run end to end.
- **SQL query counts.** A wire-protocol proxy records the SQL the app runs, so query counts and N+1 queries are asserted at the HTTP boundary, whatever the ORM or language.
- **Databases.** Postgres, MySQL, SQL Server or SQLite, with the same scenarios and the same helpers on all four, plus Redis, MinIO or any other `containers` reset between scenarios.
- **Resets.** `TRUNCATE` (`DELETE` on SQL Server, which refuses to truncate a referenced table) between scenarios with the app still running, on Postgres, MySQL and SQL Server only of the tables that hold rows or used their ids (about 1.5 ms in the trial above), and a cached migrated template, so the second run skips container start-up and migrations. For apps that need their process restarted or their in-memory state cleared too: `restart`, `reset` and `idle` ([state between scenarios](docs/state-isolation.md)).

## Install

```sh
npm i -D slicetest vitest
```

If npm stops with `ERESOLVE` and names `@types/node` (Vitest 5 asks for 22, or 24 and later; a project made by `create-next-app` had 20 when this was written), install it in the same command: `npm i -D @types/node@22 vitest slicetest`.

You also need Docker or Podman, or PostgreSQL installed on the machine (`npx slicetest doctor` checks). slicetest finds a running Podman machine on its own (on Windows too). Alternatively, pass `db.url` or set `SLICETEST_DATABASE_URL` to use an existing Postgres server, for example a CI service container.

The engines other than Postgres, running without a container runtime, and the differences on Windows are in [Databases and platforms](docs/databases.md): [PostgreSQL installed on the machine](docs/databases.md#without-docker-postgresql-installed-on-the-machine), [MySQL and MariaDB](docs/databases.md#mysql), [SQL Server](docs/databases.md#sql-server) and [SQLite](docs/databases.md#sqlite).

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

How a run works, what is reset between scenarios, what a failure prints and how secrets are hidden from output: [Configuration and how a run works](docs/configuration.md).

### Configuration reference

Every option, its default and what it does: [Configuration reference](docs/configuration.md#configuration-reference). `slicetest.config.yaml` takes the same options and has a JSON Schema for editor completion (`schema/config.schema.json`).

## YAML scenarios

Scenarios can also be written as data, for teams that don't write JavaScript. Files named `*.scenario.yaml` run with the same app, database and stubs as `.test.ts` files, and `npx slicetest` runs them without a Vitest config. Steps, matchers, captures and reusable definitions: [YAML scenarios](docs/yaml-scenarios.md).

## Documentation

| Page | What it covers |
|---|---|
| [Getting started](docs/getting-started.md) | From an empty project to a scenario of your own |
| [Configuration and how a run works](docs/configuration.md) | The run's steps, resets, failure output, `redact`, every option |
| [TypeScript API](docs/api.md) | `http`, `db`, `stub`, matchers, services, containers, races, mail, auth, webhooks, `trace()`, diagrams, reports |
| [Browser scenarios](docs/browser.md) | `slicetest/browser`: a Playwright `page` on the same database and stubs, a frontend among `services`, what a failure prints |
| [Stubs, contracts and protocols](docs/stubs-and-contracts.md) | OpenAPI contracts, `autoReply`, SSE, GraphQL, chaos, gRPC, `hosts`, recording and HAR import |
| [YAML scenarios](docs/yaml-scenarios.md) | Scenarios as data, `define` and `use` |
| [Command line](docs/cli.md) | `npx slicetest`, `--watch`, `--failed`, `--mutate`, `gen`, `record`, `session`, GitHub Actions, GitLab CI, Azure Pipelines, `doctor` |
| [Databases and platforms](docs/databases.md) | Without Docker, MySQL and MariaDB, SQL Server, SQLite, Windows |
| [Frameworks and hosted services](docs/frameworks.md) | Neon and Vercel Postgres, Clerk, Spring Boot, Next.js |
| [Using a coding agent](docs/coding-agents.md) | The `session` loop, the skill, the MCP server |

All pages, including the security model, stability promises and what each check guarantees, are listed in [docs/README.md](docs/README.md).

## Examples

`examples/` has a Node app (`node:http` + `pg`), a Python app (`http.server` + `psycopg`) and a [Spring Boot app](examples/spring-boot-api/README.md) (Java 21, Maven, JDBC) with the same API. **The same scenario files (`polls.test.ts` and `polls.scenario.yaml`) run against all three**:

```sh
npm test            # unit tests + both example apps
npm run test:dist   # the built package, and the CLI (record, session, mcp) with examples/slicetest.config.yaml
npm run test:spring # the same scenarios against the Spring Boot app (needs JDK 21 and Maven)
node dist/cli.js --config examples/slicetest.python.config.yaml   # the YAML scenarios against the Python app (needs its .venv)
npm run test:stacks # `slicetest init` to a passing run on real Django, Rails, Laravel, FastAPI, Go, … projects (needs their toolchains; name the ones you have: `npm run test:stacks -- django-stock go`)
```

Measurements, each with its raw data and its limits: [examples/comparison](examples/comparison/README.md) (the same checks with JUnit + Testcontainers + WireMock), [examples/browser-vs-api](examples/browser-vs-api/README.md) (the same check as an HTTP and as a browser scenario), [examples/agent-loop](examples/agent-loop/README.md) (the `session` loop), [examples/mutate-check](examples/mutate-check/README.md) (the verdicts of `--mutate` against real bugs) and [examples/scale](examples/scale/README.md) (resets and runs as the schema and the suite grow, with scheduled regression checks on Linux and Windows).

## Using a coding agent

A coding agent that changes a backend can run the change and read what happened. The loop is [`npx slicetest session`](docs/cli.md#try-a-change-against-the-running-app-npx-slicetest-session):

1. `session start` once; the app, database and stubs keep running (no Docker needed where PostgreSQL is installed).
2. `session request POST /polls --json '…'` and read the whole report: the response, the rows written, the stub calls, the SQL, the app's output. A stray row in another table, a service called twice or `×20` on one query shape is visible there before any test is written.
3. Fix the code and send the request again: the session restarts the app on its own when the source changes.
4. `session save <name>`, review the expectations against the requirement, and run `npx slicetest <name>`.
5. `npx slicetest <name> --mutate` and add the checks it says are missing.

The skill, the MCP server and what the server allows its caller: [Using a coding agent](docs/coding-agents.md).

## Feedback and contributing

Found a bug, have an idea, or need help? [Open an issue](https://github.com/revo1290/slicetest/issues/new/choose) using the bug report, feature request, or question form. **Japanese and English are welcome.** See [CONTRIBUTING.md](CONTRIBUTING.md) for reporting and contribution guidance.

不具合報告・機能提案・質問を[Issues](https://github.com/revo1290/slicetest/issues/new/choose)で受け付けています。日本語でお気軽に投稿してください。投稿方法は[貢献ガイド](CONTRIBUTING.md)をご覧ください。

Report vulnerabilities privately using the [security policy](SECURITY.md). See the [security model](docs/security-model.md) for what slicetest runs, writes and connects to, and the [code of conduct](CODE_OF_CONDUCT.md) for community expectations.

## Compatibility and releases

A combination is supported to the extent covered by [CI](.github/workflows/ci.yml) on pull requests and pushes to `main`. We test selected combinations and the minimum Node.js versions in the table. Use a maintained [Node.js LTS](https://nodejs.org/en/about/previous-releases) line from the table and its latest patch. We review Node.js lines as their release and maintenance status changes, and add Vitest majors, operating systems and database versions after adding CI coverage.

| Component | Tested on pull requests and pushes to `main` |
|---|---|
| Node.js and Vitest on Ubuntu | Node **22.22.0** with Vitest **4.1.12** and **5.0.3**, Node **24.7.0** with the lockfile's Vitest, and Node **26.0.0** with the latest Vitest **5.x**. Each job type-checks and builds slicetest using the lockfile, then runs the full Node/Python suite, built-package tests and CLI with its selected Vitest version. The npm ranges are Node `^22.22.0 \|\| ^24.7.0 \|\| ^26.0.0` and Vitest `^4.1.12 \|\| ^5.0.3`. |
| macOS and Windows | Node **24.x** and the lockfile's Vitest. Both run type checking, the source tests (unit, integration and repository) and the built-package and CLI tests with `SLICETEST_DB_SERVER=local`. |
| PostgreSQL | **19** (`postgres:19-alpine`) in Docker on Ubuntu, and the source tests against a server of each of **14, 15, 16, 17 and 18** through `db.url`. In local mode, **19** from Homebrew on macOS and the runner's installed PostgreSQL on Windows and in Ubuntu's local-server unit tests (runner major versions can change). |
| MySQL, MariaDB, SQL Server and SQLite | **MySQL 9.7** in Docker on Ubuntu with the lockfile's `mysql2`, and the MySQL scenarios against **MySQL 8.0** and **8.4** and **MariaDB 10.11** and **11.4** through `db.url`. **SQL Server 2025** (`mcr.microsoft.com/mssql/server:2025-latest`) in Docker on Ubuntu with the lockfile's `mssql`, and the SQL Server scenarios against **2022** and **2025** through `db.url`, plus **2022 Express** on Windows. **SQLite** via the Node binary's `node:sqlite` in Ubuntu's full suite and in the isolation tests on macOS and Windows. |
| App stacks on Ubuntu | Node and Python examples above. Separate Node **24.x** jobs cover the Spring Boot example and JUnit comparison (Java 21, Maven), and test `slicetest init` through a passing run with the packed package on Express with SQL or Prisma (7, and 6 with a `directUrl`), FastAPI with Alembic/PostgreSQL or SQLite, Flask with SQLite, Django with SQLite or PostgreSQL, Rails, Laravel, Go with pgx, ASP.NET Core without a database, Spring Boot in a multi-module Gradle build (applied by a convention plugin), and ASP.NET Core with EF Core and FastAPI with SQLAlchemy (pymssql) on SQL Server (the image's license accepted in the project's `compose.yaml`). Laravel and Django on SQL Server need Microsoft's ODBC Driver 18, whose license CI doesn't accept, so their settings are only checked by the unit tests. |

The Node 24 minimum includes [the SQLite fix for numbered positional parameters](https://nodejs.org/en/blog/release/v24.7.0).

Vitest 4 users of the TypeScript matchers need `skipLibCheck: true`. With declaration checking enabled, TypeScript reports TS2428 because Vitest 4 and 5 declare `Matchers` with different type parameters.

Docker on Ubuntu is the container runtime covered by CI. Podman on macOS has been used by the maintainer. Container-based tests on macOS and Windows, Postgres.app, other MySQL major versions, SQL Server 2019 and earlier, and a MariaDB started from an image (as opposed to a server you give in `db.url`) are outside this CI coverage. Track the [additional database matrix](https://github.com/revo1290/slicetest/issues/15) for other versions.

The [weekly compatibility workflow](.github/workflows/compatibility.yml) runs the Ubuntu Node/Python suite and built-package tests on the latest stable Node.js and the npm `latest` versions of direct runtime and development dependencies, including Vitest, with a freshly resolved dependency tree. It runs on Mondays at 19:23 UTC, on demand, and on pushes that change the workflow. If a scheduled run fails, it opens a GitHub issue linking to the run when no compatibility issue is already open. The weekly results are an early signal for dependency changes. The declared ranges and CI table define support.

**Releases.** Before 1.0, a minor version (`0.N.0`) may change behavior or configuration, and a patch version (`0.N.P`) only fixes bugs. [CHANGELOG.md](CHANGELOG.md) lists every change. [docs/stability.md](docs/stability.md) lists what counts as public (exports, config keys, step kinds, CLI flags and exit codes, MCP tools, and the versioned JSON of `session --format json` and `list --json`), what doesn't, the deprecation policy, and the tests that pin them. A renamed config key keeps working for at least one minor version and prints one warning naming the file and the new key. See the [1.x release lifecycle](docs/api-stability.md). Pin the minor (`"slicetest": "~0.15.0"`) and upgrade on purpose: read the entries between your version and the new one, run `npx slicetest doctor`, and review snapshot diffs instead of running `-u`. A change that can make a passing suite fail (a check that got stricter, a key that was removed) is called out in that version's entry as it is released.

**Verifying a release.** From the release after 0.11.0, each version is published by [`.github/workflows/release.yml`](.github/workflows/release.yml) when the maintainer pushes its tag: on Ubuntu it runs `npm ci`, the typecheck, `npm test` and `npm run test:dist`, packs the build it tested, and publishes that tarball with npm [trusted publishing](https://docs.npmjs.com/trusted-publishers) (no npm token is stored in the repository). A prerelease (`0.12.0-beta.1`) goes to the `next` dist-tag and is marked as a prerelease on GitHub, so `npm install slicetest` doesn't pick it; `npm install slicetest@next` does. 0.11.0 and earlier were published from the maintainer's machine and have neither of the following.

- Provenance: the version's page on npmjs.com shows the commit and the workflow run that built it, and `npm view slicetest@<version> dist.attestations` prints the attestation's URL. In a project that installed slicetest, `npm audit signatures` checks the registry signatures and provenance attestations of every installed package: slicetest should be counted under "verified attestations".
- SBOM: each GitHub release has `slicetest-<version>.cdx.json` (CycloneDX, written by `npm sbom` from `package-lock.json`). It lists the dependency versions the release was tested with; packages used only for developing slicetest carry `cdx:npm:package:development`. Your own install resolves the ranges in `package.json` and can pick newer versions.

Dependabot proposes updates to the npm dependencies and the GitHub Actions every week, the Actions are pinned to commit SHAs, CodeQL analyzes the code and the workflows on every push to `main` and every pull request, and the [OpenSSF Scorecard](https://scorecard.dev/viewer/?uri=github.com/revo1290/slicetest) rates the repository's practices weekly.
