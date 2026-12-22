---
name: slicetest-write-tests
description: Write slicetest scenarios (TypeScript or *.scenario.yaml) that drive an app over HTTP with a real Postgres and stubbed outbound APIs. Use when adding or fixing slice tests in a project that uses slicetest.
---

# Writing slicetest scenarios

slicetest runs the app as a real process against a real Postgres and stub servers. A scenario checks three boundaries: the HTTP response, the rows in the database, and the calls to third-party APIs. The full reference is in the package docs (`node_modules/slicetest/docs/README.md` lists the pages; `node_modules/slicetest/README.md` is the overview).

## Before writing

1. Find the config: `slicetest.config.yaml` (YAML scenarios / CLI) or the `slicetest(...)` plugin in `vitest.config.ts`. Note the `stubs`, `services` and `openapi` it declares; a scenario can only use stubs that are declared there.
2. Match the project: if it has `*.scenario.yaml` files, write YAML; if it has `*.test.ts` scenarios, write TypeScript. If it has neither, run `npx slicetest init`.
3. Read the endpoint's handler and the migration for the tables it touches, so assertions use real column names.

## Try the endpoint first: `slicetest session`

While implementing or fixing an endpoint, look at what it actually does before writing assertions. A session keeps the app, database and stubs running and reports, for each request alone, the response, the rows written, the stub calls, the SQL and the app's output.

```sh
npx slicetest session start                                   # returns once the app is ready
npx slicetest session stub slack POST /hook --status 200 --body ok
npx slicetest session make polls '{"title":"Tea?"}'          # arrange rows that fit the schema
npx slicetest session request POST /polls --json '{"title":"Dogs or cats?","a":"Dogs","b":"Cats"}'
```

1. Read the whole report, not just the status: an extra row in another table, a stub called twice, a `→ 501 (no route matched)` call, `×N` on one SQL shape (N+1), an exception in `app output`, or `note:` lines.
2. Fix the code and send the request again. A source change restarts the app (after `app.build`) before the next request; a migration or config change needs `session stop` then `session start`. `session reset` starts again from a clean database.
3. When the behaviour is right, `npx slicetest session reset`, replay the steps that matter, and `npx slicetest session save <name>`. Then open the file: its expectations are what the app answered. Replace them with what the requirement says (exact values, the stub call's `when:` body), split it by behaviour, and run `npx slicetest <name>`.
4. Credentials show as `[redacted]` in reports. To send one the app issued, write `{{last.json.<path>}}` (`-H 'Authorization: Bearer {{last.json.access_token}}'`). Use test values. `save` replaces detected secret inputs with environment references and lists the variables to set for replay.
5. `npx slicetest session stop` when done. `--format json` gives any command's result as JSON; check its `schemaVersion` (1) before reading it, and see `schema/session-output.schema.json` for each command's keys.

## TypeScript

```ts
import { expect } from "vitest";
import { scenario } from "slicetest";

scenario("creating a poll stores it and notifies Slack", async ({ http, db, stub }) => {
  stub("slack").on("POST", "/hook").reply(200, "ok");         // arrange stubs before the request

  const res = await http.post("/polls", { title: "Dogs or cats?", a: "Dogs", b: "Cats" });

  expect(res).toHaveStatus(201);
  expect(await db.changes()).toEqual({
    polls: { inserted: [expect.objectContaining({ title: "Dogs or cats?" })], updated: [], deleted: [] },
  });
  expect(stub("slack")).toHaveReceived("POST", "/hook", { json: { text: "New poll: Dogs or cats?" } });
});
```

## YAML

```yaml
# yaml-language-server: $schema=https://unpkg.com/slicetest/schema/scenario.schema.json
scenarios:
  - name: creating a poll stores it and notifies Slack
    steps:
      - stub: slack
        on: POST /hook
        reply: { status: 200, body: ok }
      - request: POST /polls
        json: { title: Dogs or cats?, a: Dogs, b: Cats }
        expect: { status: 201 }
      - changes:
          polls: { inserted: 1 }
      - received: slack
        call: POST /hook
        times: 1
```

## Guidelines

- Arrange data with `db.insert` (YAML: `insert:`), then `db.checkpoint()` (YAML: `checkpoint: true`) so `changes` only shows what the app wrote.
- Prefer `db.changes()` / `changes:` over querying single tables: it also fails on writes you didn't expect.
- Cover failure paths of outbound APIs: `.once().reply(500)` then a success route for retries, `.delay(ms)` for timeouts, `.networkError()` for dropped connections.
- The database is reset between scenarios; the app's memory isn't. If a scenario fails only after another one ran, suspect a cache or a late write, and set `app.restart: scenario`, `app.reset` or `app.idle` (`docs/state-isolation.md` in the package) rather than adding sleeps.
- Passing contract checks and snapshots don't show the expected values are right: check them against the requirement, and review `-u` updates.
- For background work use `vi.waitFor` / `expect.poll` (YAML: `within: <ms>`), or `service("worker").waitForLog(/.../)` (YAML: `log:`). Never add fixed sleeps.
- Don't reset the database or clear stubs yourself; slicetest does it before every scenario. Don't use `.concurrent`.
- Every call the app makes to a stub must match a registered route (or `autoReply`), otherwise the scenario fails with a 501.
- A scenario recorded with `npx slicetest record` is a draft: rename it, split it by behaviour, and replace loose expectations (`$type`, change counts) with the values the behaviour is about.
- For endpoints where two users could collide (bookings, stock, votes, payments), add a race scenario: `http.concurrently(10, ...)` plus `toHaveStatuses` and a database check (YAML: `concurrency:` with `expect.statuses`).
- When the config has `mail: true`, check the mail the app sends with `await mail.waitFor({ to, subject })` (YAML: `mail:` step) and follow `links[0]` instead of reading tokens from the database.
- When the config has `auth`, authenticate with `auth.header({ sub, roles })` (YAML: `auth:` on the request) instead of logging in through the UI or reading tokens from the database. Cover rejection with `auth.header({}, { expired: true })` / `{ wrongKey: true }`.
- Send inbound webhooks with `http.webhook(path, payload, { provider, secret })` using the secret from the app's env, and cover `invalidSignature: true` / `stale: true`. Don't disable the app's signature check.
- To test retries or fallbacks, register the normal reply and add `stub(name).chaos({ failFirst: n })` (YAML: `chaos:` step) instead of chaining `replySequence` of errors; use a fixed `seed` for random faults.
- With `db: { queries: true }`, guard list endpoints against N+1 with `expect((await db.queries(() => http.get(path))).repeated()).toEqual([])` (YAML: `expect: { queries: n }`).
- Arrange rows with `db.make(table, { only the columns the scenario is about })` (YAML: `make:`) rather than spelling out every required column; it creates parent rows for required foreign keys.
- If `openapi` has `minCoverage`, add scenarios for the documented statuses the coverage table marks with ✗.
- For GraphQL APIs, stub by operation with `stub(name).graphql("Op", { variables }).data({...})` (YAML: `graphql: Op` on stub / received steps), and call the app's endpoint with `http.graphql(query, variables)` checked by `toHaveGraphQLData()`, since GraphQL errors come back with status 200.
- For gRPC, a stub with `grpc: { proto }` in the config answers by method: `stub(name).grpc("pkg.Service/Method", { json }).reply({...})` / `.stream([...])` / `.fail("UNAVAILABLE")` (YAML: `grpc:` on stub / received steps). With a top-level `grpc`, call the app with `grpc.call(method, message)` (YAML: a `grpc:` step) and check `toHaveGrpcStatus()`: a non-OK status is a response, not an exception. Write messages in the `.proto`'s field names or JSON names; replies come back with lowerCamelCase names.
- In YAML, move steps several scenarios repeat (signing up, logging in) into a top-level `define:` with `params`, and call them with `use:` + `with:`.
- To check a response's shape without pinning its values, use `toMatchSchema("openapi.yaml#/components/schemas/X")` (YAML: `expect.schema`).
- When a stub call goes unanswered, the failure output names the closest route and the first difference (path, header, `json.field`); fix whichever side is wrong rather than loosening the route.

## Running

```sh
npx slicetest                    # YAML scenarios via the CLI
npx slicetest polls -t voting    # filter by file and scenario name
npx slicetest --failed           # only the scenarios that failed last time
npx slicetest polls --mutate     # which bugs would these scenarios not notice?
npx slicetest --watch            # rerun on changes to scenarios and to the app's source
npx vitest run                   # TypeScript scenarios via the Vitest plugin
```

Once a new scenario passes, run it with `--mutate` (`SLICETEST_MUTATE=1` with Vitest). It lists the bugs in the app that would still pass, with a check for each. Add those the requirement cares about, with the requirement's value rather than the suggested one, and leave out fields nobody depends on.

When a scenario fails, read the `--- slicetest ---` block: it lists the requests, unmatched stub calls (with the closest route), stub routes never called, database changes and the app's output during that scenario. `await diagram()` gives the same story as a Mermaid sequence diagram. Fix the cause in the app or the scenario; don't loosen assertions to make it pass.
