# YAML scenarios

[Documentation](README.md) · [README](../README.md)

Scenarios can also be written as data, for teams that don't write JavaScript; the steps cover most of the [TypeScript API](api.md). Files named `*.scenario.yaml` are picked up automatically, next to your `.test.ts` files, and run with the same app, database and stubs. To run them without any JavaScript project, see [`npx slicetest`](cli.md#without-any-javascript-npx-slicetest).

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
| `submit: <button>` | `form`, `fields` (`{ file: path }` for a file input), `headers`, `follow`, `expect: { status, headers, json, text, html }` (`html` is `text` without comments and the content of `<script>`, `<style>` and `<template>`; `status` may be a class, `2xx`, or a list, `[200, 204]`; `duration: 300` fails a response slower than 300 ms, `duration: { $lt: 300 }` takes matchers; `cookies: { sid: { httpOnly: true, sameSite: Lax }, tracking: null }` checks the cookies it sets and their attributes, `null` for one it must not set; `events: [{ event: message_start }, { data: "[DONE]" }]` checks a `text/event-stream` response's events in order, others allowed between), `capture` (also from `events.0.data.id`). Submits a form of the page the last request returned, like `http.submit()`; `submit: true` presses the form's only button. |
| `request: METHOD /path` | `headers`, `query`, one of `json` / `form` / `multipart` / `body` / `graphql: { query, variables, operationName }`, `expect.schema` (a JSON Schema, or `../openapi.yaml#/components/schemas/Poll` relative to the file), `follow`, `expect: { status, headers, json, text, html }` (`html` is `text` without comments and the content of `<script>`, `<style>` and `<template>`; a header set to `null` must be absent: `x-powered-by: null`), `capture`. `timeout: <ms>` fails it, by name, when the app doesn't answer in time. `concurrency: n` sends it `n` times at once; `expect` then applies to each response, and `expect.statuses: { 201: 1, 409: 9 }` counts them (classes count the responses no listed code takes: `{ 201: 1, 4xx: 9 }`). |
| `grpc: <package.Service/Method>` | `message` (a list for a client stream), `metadata`, `timeout`, `expect: { status, statusMessage, message, messages, metadata, trailers, duration }` (`status` defaults to `OK`, by name or code), `capture` (from `status`, `code`, `statusMessage`, `message`, `messages`, `metadata`, `trailers`), `within`, `every`. Calls the app's gRPC API, like `grpc.call()`. |
| `insert: <table>` | `rows`, `capture` (from `row` / `rows`) |
| `request` with `auth` | `auth: true` or the claims: sends a bearer token from the `auth` issuer |
| `request` with `webhook` | `{ provider, secret, event, stale, invalidSignature }`: signs the body like that provider's deliveries |
| `chaos: <stub>` | `failFirst`, `errorRate`, `statuses`, `networkErrorRate`, `latency`, `seed`, as in `stub(name).chaos()` |
| `make: <table>` | `rows` (a mapping, or a list for several rows), `count`, `capture` (from `row` / `rows`), as in `db.make()` |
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
| `snapshot: true` | The scenario's [trace](api.md#scenario-snapshots-trace) so far must match its stored snapshot. `mask: [keys]` hides more values. |

A gRPC scenario, against the config in [gRPC](stubs-and-contracts.md#grpc-stubs-the-apps-own-grpc-api-and-proto-contracts):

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

## Reusing steps: `define` and `use`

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
