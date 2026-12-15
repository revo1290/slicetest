# Frameworks and hosted services

[Documentation](README.md) · [README](../README.md)

Notes for stacks that need a setting or two beyond the defaults. `slicetest init` writes these settings when it detects the stack; the list of what it detects is in the [README](../README.md#what-slicetest-init-detects).

## Neon and Vercel Postgres

Apps on Neon's serverless driver (`neon()` from `@neondatabase/serverless`, `drizzle-orm/neon-http`, `@vercel/postgres`'s `sql`) send each query over HTTPS to Neon, not to a Postgres port. With `db: { neon: true }`, `{{db.url}}` is a Neon-style connection string, and slicetest answers the driver's HTTP queries (single statements and `transaction()` batches) from the test database. The driver, its type parsing and its errors (with Postgres's `code`) are the real ones; `db.queries` sees the SQL. `slicetest init` sets it when the driver is a dependency. The driver's WebSocket mode (`Pool`, `Client`) isn't covered.

With Drizzle, `drizzle-kit push` and `migrate` connect through the project's driver; with only Neon's installed, they try a WebSocket a local server doesn't answer, and exit 0 anyway (slicetest stops when a migration leaves the database without tables). Generate the SQL instead (`npx drizzle-kit generate`) and let slicetest apply it: `migrate: { sql: db/migrations }`, which `slicetest init` reads from `drizzle.config`'s `out`.

## Clerk

Clerk verifies session tokens with keys from its Backend API, and reads users from it. Both are stubbed, and the tokens come from slicetest's issuer, so requests run as any user, with no Clerk account. With `auth` on, the stub for `api.clerk.com` answers `GET /v1/jwks` with the issuer's keys by itself (a route of your own for it comes first); the users are the scenario's to give:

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

In YAML, the same sign-in is a `stub: clerk` step for `GET /v1/users/:id` with that body, then `auth: { sub: user_1, sid: sess_1 }` on the `request` step. The SDK reads the arrays and `object` fields above, so keep them.

`CLERK_JWT_KEY` with `{{auth.publicKey}}` would avoid fetching the keys, but Next.js inlines environment variables into middleware at build time, before the key exists. Without a token, `auth.protect()` in middleware answers API routes with 404.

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
    MANAGEMENT_ENDPOINT_HEALTH_PROBES_ENABLED: "true"   # with the actuator: health is 503 until the runners have run
  ready: { path: /actuator/health }
  readyTimeout: 120000
  scope: worker                    # one JVM per worker, kept for all of its test files
workers: 2
```

The port opens before Spring calls the `CommandLineRunner` and `ApplicationRunner` beans, so an app that answers there would count as ready while a runner still writes its rows (which then show up in the first scenario's changes instead of being emptied by the reset) or fails and stops the app. With the actuator, `init` turns on the health probes: `/actuator/health` then answers 503 until the runners have run (Spring Boot 4 does this by itself; 2.7 and 3.x need the variable). Without the actuator, the note says so; add it, or wait for a log line the app prints at the end of its runners with `ready: { log: ... }`.

In a multi-module Gradle build the plugin is usually not in the root build file. `init` also looks at the subprojects, at the precompiled script plugins of `build-logic/` and `buildSrc/` (a convention plugin such as `conventions.boot-application` that applies `org.springframework.boot`) and at the plugin aliases of `gradle/libs.versions.toml`. When exactly one subproject applies the plugin, the tasks are that module's (`./gradlew :boot:bootJar -q`, `./gradlew :boot:bootRun -q`), because a `bootRun` at the root runs every module that has the task. When several do, the root tasks are kept and the note says to name the module.

Starting a JVM takes seconds, so by default (`scope: file`, one app per test file) the start-up dominates: 8 test files took 28 s on a Spring Boot 4 app. With `scope: worker` the app is started once per Vitest worker and kept for every file that worker runs, and `workers` caps how many there are: 18 s with the default worker count, 10 s with 2, 8 s with 1. Scenarios stay independent, since the database, stubs and cookies are reset between them either way; what's shared is the app process (and its in-memory state, such as caches).

Springdoc serves the spec at `/v3/api-docs`: `openapi: { fromApp: /v3/api-docs }` checks every response against it and reports its coverage, without a spec file in the repository. Generated specs often miss error responses and nullable fields, which this makes visible. Each worker validates against the spec served by its app process.

Apps that run Hibernate with `ddl-auto: validate` against schema-owning migrations (Atlas, or a migration command) work as they are: slicetest migrates, Hibernate validates the result at start-up. For a faster start, build a jar once with `build: ./gradlew bootJar -q` and run `command: java -jar build/libs/app.jar`. Calls to hard-coded hosts (GitHub, Google, …) are caught with [`hosts`](stubs-and-contracts.md#hard-coded-hosts-hosts).

## Next.js

Nothing Next-specific is needed beyond two settings. `slicetest init` writes both when `package.json` has `build` and `start` scripts:

```yaml
app:
  build: npm run build   # `next start` serves the last build; without this, scenarios can pass against old code
  command: npm start     # next start reads $PORT
  env: { PORT: "{{app.port}}", DATABASE_URL: "{{db.url}}" }
```

- **Server actions** are ordinary form posts when JavaScript is off, as long as the Server Action itself is the form's `action`. Request the page, then `submit:` the button; the action id and bound arguments travel in hidden inputs, so scenarios keep working when a build changes the ids. A client function that wraps the action (`useActionState`, `<form action={formAction}>`) makes React write `action="javascript:throw new Error('React form unexpectedly submitted.')"`, which only a browser can run: `submit:` fails and says so. Pass the Server Action to `action` directly, or call the Route Handler with `request:`. A page drawn only by client components has no `<form>` in its HTML either.
- **Route handlers and pages** are plain HTTP: `request: GET /api/...` and `text: { $contains: ... }`. `text` is the whole response, and a page also carries the payload React hydrates from (`<script>self.__next_f.push(...)</script>`, with the props of every client component), so it can match a string the page never shows: a client provider that renders nothing before it mounts leaves an empty `<body>` and still passes. Use `html: { $contains: ... }` to match the markup only: it leaves out comments and the content of `<script>`, `<style>` and `<template>`. React may put `<!-- -->` between adjacent text nodes, so match on a word rather than on `75%` built from two values.
- **Rows inserted by migrations** (seed data in an Atlas or Prisma migration) are truncated before every scenario, like everything else. Create what a scenario needs with `make`, or move shared rows to `db.seed`.
