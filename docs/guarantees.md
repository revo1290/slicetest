# What slicetest's checks do and don't guarantee

Each check below catches a defined kind of mistake. None of them proves the app is correct. For every one: what it catches, an example, and what it can't catch, with an example. This is read from the implementation (`src/protocols/openapi.ts`, `src/protocols/grpc.ts`, `src/stubs/recording.ts`, `src/database/db.ts`, `src/reporting/trace.ts`) and its tests, not measured on real projects.

## OpenAPI: your app's responses

With `openapi: openapi.yaml`, every response the app gives to `http` during a scenario is checked against the spec.

| Catches | Can't catch |
|---|---|
| A status the spec doesn't document for that operation (`GET /polls/{id} responded 500, which openapi.yaml doesn't document`). | A response with the right shape and the wrong value: `{ "total": 100 }` where it should be `120` passes if `total` is a number. |
| A JSON body that breaks the schema: wrong type, missing required property, enum mismatch (`/id must be integer`). | Extra fields, unless the schema says `additionalProperties: false`: JSON Schema allows them by default. |
| A content type the response doesn't list. | Response headers the spec doesn't list for that response, and any response header's meaning. A header the spec lists is checked: it must be there when `required`, and its value must fit its schema. `Content-Type`, `Accept` and `Authorization` are left to the content check. |
| A path or method that isn't in the spec at all. | A body that isn't JSON (HTML, CSV, files): only its content type is compared. A response without a content type isn't held to a body schema. |
| | A spec that is wrong or incomplete. The check compares the app with the spec; if both are wrong the same way, it passes. A spec the app generates for itself (`openapi.fromApp`) often misses error responses and nullable fields, which shows up as failures, but it can also describe a bug as the contract. |

## OpenAPI: the services you stub

With `stubs: [{ name, openapi }]`, the app's calls to the stub and the stub's replies are checked against the provider's spec. The guarantee is limited: **a reply you wrote can't contradict what the spec documents**.

| Catches | Can't catch |
|---|---|
| A stub reply with a status or body the spec doesn't document (`200 { ok: true }` where the spec documents `202 { messageId }`). | The real provider behaving differently from its published spec: undocumented errors, outdated spec, fields it stopped sending. |
| A required query parameter the app didn't send, or a query value outside its schema (`?limit=abc` for an integer); a required header parameter it didn't send; a missing required body; a body that breaks the request schema; a wrong request content type. | `Authorization`, `Accept` and `Content-Type` as required headers, header values, and path and cookie parameters: those aren't checked. |
| An operation that isn't in the spec (the call fails the scenario). | Whether the values make sense to the provider: a well-formed `customer: "cus_nope"` that doesn't exist, a currency it doesn't support, rate limits, idempotency. |
| | A stub reply without a content type: its body isn't compared. |

`autoReply` answers calls from the spec's examples or values built from its schemas. Those are valid per the spec, not necessarily what your code needs: register routes for the replies a scenario depends on.

## gRPC: `.proto` files

With `grpc: { proto }` (the app's own API) and `stubs: [{ name, grpc: { proto } }]` (services the app calls), messages are checked against the `.proto` files in two ways. A message slicetest builds from JSON (a `grpc.call()` request, a stub's reply, a condition) is checked field by field before it is encoded. A message the app sends (its reply to `grpc.call()`, its request to a stub) arrives as bytes and is walked on the wire against the message type.

| Catches | Can't catch |
|---|---|
| A method that isn't in the files, named with the closest one (`billing.v1.Billing/Authorize is not a method in billing.proto; closest: billing.v1.Billing/Charge`). The call fails the scenario. | Which statuses a method returns. A `.proto` doesn't document errors, so any status passes the check: an app answering `INTERNAL` where it should say `NOT_FOUND` is caught only by `toHaveGrpcStatus` / `expect.status`. |
| In a request, reply or condition you write: a field the message doesn't have (with the fields it has), a wrong JSON type, an integer out of range or past what a JSON number holds, a value that isn't in the enum, two members of a oneof, a malformed `Any`, `Timestamp` or `Duration`. A stub reply that breaks its output type fails where it is registered; one built by a function is answered with `INTERNAL` and fails the scenario. | A field that is missing. In proto3 an unset field and a field set to its default (`0`, `""`, `false`) are the same bytes, so a reply that forgot `amount` reads as `amount: 0`. |
| What the app sends, on the wire: a field number the message doesn't have, a field sent with another encoding than its type (`amount: sent as length-delimited, but int64 is varint`: the app was built from a `.proto` that declares it a string), an enum number with no value, a `string` that isn't UTF-8, bytes that aren't a protobuf message. | A field renamed or changed to another type with the same encoding, under the same number (`int32` ↔ `int64` ↔ `uint64`, `string` ↔ `bytes` holding UTF-8): names aren't on the wire and the bytes read the same. |
| | Metadata (headers and trailers): neither their names nor their values are in a `.proto`. |
| | A `.proto` that differs from what the real service runs. The check compares traffic with the files you give it; keep them pinned to the provider's published version. |
| | Whether the values make sense: a well-formed `customer_id` that doesn't exist. |

The coverage report at the end of the run counts **methods of the app's service** that answered a `grpc.call()` with any status, and lists the statuses seen. `grpc.minCoverage` fails a full run below the threshold, including at 0% if no methods answered. A positive threshold also fails the run when coverage cannot be calculated. As with OpenAPI coverage, 100% means each method answered once, not that its behaviour was tested. For a stub with a `.proto`, the run lists which of its methods the app called, deprecated ones flagged.

## Recording and replay

A recorded stub replays what the real service answered **at the time of recording**, for requests identical in method, path, query and body. Credential-named values (`api_key`, `password`, …) are redacted before the comparison, so requests that differ only in those match.

| Catches | Can't catch |
|---|---|
| The app's request changed: no recording matches, the call gets a 501 (unless `autoReply` answers from the spec instead) and the scenario fails with a hint to record again. | The real service changing after the recording: a renamed field, a new error, a removed endpoint. Replays are offline, so nothing notices. |
| Replies that contradict the provider's spec, when the stub also has one. | Recordings that were never right: recorded with a wrong account, a sandbox that behaves unlike production. |
| | Secrets stored in places the redaction doesn't look at. Request headers are never stored; credential names in queries and bodies, token shapes and what [`redact`](#redaction) lists become `[redacted]`; everything else is stored as sent. Review the file before committing it. |

A gRPC stub with an `upstream` records the same way: a call is identified by its method and request message (with the same redaction), and the status, its message, the reply messages and response metadata other than transport headers are kept. A reply the real service sends that its `.proto` doesn't allow stops the recording with the problems listed.

To notice changes in the real service, re-record on a schedule (delete the entries, run once with `SLICETEST_RECORD`) and review the diff, or check the real service with a separate contract test. slicetest doesn't do either on its own.

## Redaction

[`redact`](configuration.md#secrets-in-output-redact) replaces credentials in what slicetest writes. Scenarios compare the real values.

| Hides | Can't hide |
|---|---|
| Values under credential names, also at the end of a longer name (`DB_PASSWORD`, `githubToken`, `aws_secret_access_key`), and the names, headers and columns the config lists, in JSON, forms, query strings, headers and rows. | A secret under a name that doesn't say so and isn't listed (`data`, `value`), or in a path segment (`/reset/abc123`). |
| `name=value`, `name: value` and quoted forms in logs, messages and SQL; JWTs, `Bearer` / `Basic` credentials and URL passwords anywhere; whatever `redact.patterns` match. An unquoted value with spaces is hidden whole after `name: `, and on a line that starts with `name=`, up to a `,`, `;`, `&`, quote, bracket or the next `name=` or `name:`. | Other free text: `your code is 123456`, positional SQL values (`VALUES ('a', 'hunter2')`). In the middle of a line, what follows the first space of `name=two words`; quote such values. Use `redact.patterns`. |
| `redact.columns` in changes, rows and `db` results. In a query's result or an assertion, which don't say their table, a listed column name is hidden under any. | A listed column selected under another name (`SELECT ssn AS n`). |
| The same values re-encoded as a JSON string inside JSON. | Transformed values (base64, hashes, reversed, split across lines). |
| Assertion messages, stacks and diffs of a scenario. | The source lines a test runner quotes (a literal written in the test file), and what your own test code or the app writes elsewhere (`console.log` in a test, files). |
| The page's URLs, requests and console lines in a browser scenario's failure output. | What a screenshot shows: it is an image. `browser.screenshots: false` turns them off. |

Generated YAML from `record` and `session save` replaces detected secret inputs with environment references. This lets replay run with test credentials held outside the file. The detection limits above apply.

## Browser scenarios

[`slicetest/browser`](browser.md) checks the app through a page on the same database and stubs.

| Catches | Can't catch |
|---|---|
| A flow that breaks between the page and the database: the form posts the wrong field, the frontend forwards to the wrong place, the page shows an error instead of the result, or the rows and outbound calls behind a click aren't what the scenario expects. | What the page looks like (no visual comparison), and differences between browsers it wasn't run in (`browser.name` picks one). |
| State one scenario leaves in the browser (cookies, storage) reaching the next: each gets a new browser context. | Calls the browser makes to third parties itself: stubs answer the app's calls only, and `offline` doesn't apply to the browser. |
| | A page that works only by timing: Playwright waits for what a locator asks for, so a slow render passes where a user might have clicked earlier. |

A screenshot shows whatever the page displayed and isn't [redacted](#redaction).

## `trace()` and snapshots

`expect(await trace()).toMatchSnapshot()` pins the requests to the app and their responses, the calls to stubs with the replies' statuses, the mail, and the database changes, with dates and UUIDs masked (the exact fields are below).

| Catches | Can't catch |
|---|---|
| A change in what the trace holds, as a diff in review: a new outbound call, a different status or response body, an extra row, a column written differently. The trace has, per request to the app: method, path and query, status and response body; per stub call: method, path and query, request body and the reply's status; the mail; the database changes. | Whether the pinned behavior is right. A snapshot records what the app does today, bugs included; the first run and every `-u` accept whatever it shows. |
| | Anything not in the trace: request bodies and headers sent to the app, response headers (a cookie attribute), reply bodies and headers of a stub, logs, files, other stores. Masked values (dates, UUIDs) aren't checked. |

A snapshot update is a change to what the tests expect, so review it like a change to an assertion. The same goes for scenarios produced by `slicetest gen` and `slicetest record`: they start from the spec or from what the app did, so a misunderstanding in either is copied into the expected values.

## `db.changes()`

A diff of the database between the start of the scenario (after reset and seed, or the last `checkpoint()`) and now, matched by primary key.

| Catches | Can't catch |
|---|---|
| A write to a table the test didn't list, when asserted with `toEqual`; which columns an update changed. | A row written and deleted again inside the scenario: it's a net diff, only the end state counts. |
| An insert that should have happened and didn't. | Tables outside `db.schemas` (default `public`), tables in `db.keep`, migration bookkeeping tables, and columns in `db.ignoreChanges` / `ignore`. |
| | A table the app creates while a scenario runs: it is emptied from the next reset on, but `db.changes()` of the scenario that created it doesn't list it (the list is read at each reset). |
| | Writes to anything but the database: Redis, files, a queue. |
| | Reads. A query that returns the wrong rows changes nothing. |

A table without a primary key reports an update as one deleted row plus one inserted row.

## OpenAPI coverage

The report counts **documented responses of your app's spec**: each `METHOD /path` + status key the spec lists (`200`, `404`, `4XX`, `default`) is covered when a scenario's `http` request got a response that falls under it, crediting only the most specific key: the exact status, else `4XX`, else `default`. A 404 on an operation that documents both `404` and `default` covers `404` only. The percentage is covered keys over all keys in the spec.

| Counts | Doesn't count |
|---|---|
| A `404` on `GET /polls/{id}` that some scenario produced. | Lines or branches of your code, or business rules. 100% means every documented response was seen once, not that the behavior behind each was tested. |
| | How many different inputs reached a response, or whether the scenario that produced it asserted anything about it. |
| | Responses to requests that didn't go through the scenario's `http` client, and undocumented responses (those fail the scenario instead). |

Thresholds are checked against the ratio before rounding, including 0% when an API is documented and no responses were observed. A full `openapi.fromApp` run with a positive threshold fails if the spec cannot be collected. A run filtered by file, `-t`, `--tag` or a shard is exempt from the threshold and reports available coverage as partial.

## Unexpected stub calls and unused routes

| Catches | Can't catch |
|---|---|
| A call to a stub that no registered route (or recording, or `autoReply`) answers: the scenario fails with the closest route and why it differed. | A call the app should have made and didn't, unless a route is registered and `strictStubs` is on (or `toHaveReceived` is asserted). |
| With `strictStubs`, a registered route the app never called. | Calls to hosts no stub covers, unless `offline: true` refuses them. A client that ignores proxy settings goes around `hosts` and `offline`. |

## `--mutate`

[`npx slicetest --mutate`](cli.md#finding-missing-checks-npx-slicetest---mutate) measures the scenarios, not the app: of the bugs it can simulate at the app's boundaries, how many make at least one scenario fail.

| Catches | Can't catch |
|---|---|
| A response field, a row, a column or a stub call that the scenarios produce and nothing checks. | An expected value that is wrong. A scenario that insists on the wrong price scores as well as one that insists on the right one. |
| An outbound call made twice where the scenario only checks that it was made. | Behaviour no scenario triggers: an input, a branch or an endpoint nobody sends a request to isn't in the total. [OpenAPI coverage](#openapi-coverage) shows endpoints without one. |
| A check that looks strict and isn't (`toHaveRow` without the column that matters). | Bugs of other kinds: races, slow queries, extra rows in a table nobody looks at, a missing permission check, headers, and the boundaries it [doesn't try](cli.md#finding-missing-checks-npx-slicetest---mutate). |

100% therefore means that every value the scenarios made the app produce, of the kinds it tries, is checked by one of them. It doesn't mean that the app is right or that the scenarios are complete. Not every unchecked field deserves a check, either: pinning a value nobody depends on makes a suite brittle, so read the list before setting `--min-score` at 100.

A simulated value is one wrong value among many (another number, text with a suffix). A schema check can notice that one because it falls outside an `enum` or a format, where a wrong value inside it would pass.

In [a measurement on the example app](../examples/mutate-check/README.md), 20 real bugs in its source got the same verdict as their simulated counterparts from two suites (40 of 40). That is one small app and bugs of the kinds it simulates.

## `slicetest session` reports

A request's report is a record of what happened while that request ran, not a verdict: nothing in it passes or fails.

**Shows:** the response (for a `request gRPC`, the status, its message and the reply messages); rows inserted, updated and deleted in the tables slicetest resets (the same set and `db.ignoreChanges` as `db.changes()`); every call the app made to a stub during the request, with the closest route for one no route answered; OpenAPI and `.proto` mismatches of the response and of stub traffic; the SQL the app sent through the `db.queries` proxy; mail; hosts reached without a stub; what the app and services printed; a process that exited.

**Doesn't show:** effects the app finishes after it answered, unless `app.idle` says when it is done (the report waits for it, up to 30 s, and says when it gave up); writes to tables slicetest doesn't reset (`db.keep`, other schemas) or outside the database (files, caches, Redis); calls that bypass the proxy settings, when `hosts` intercepts; whether the response or the rows are *right*. Requests are handled one at a time, so a report doesn't include another request's effects, but anything the app does on its own in that interval (a timer, a queue consumer) is included.

**Raw SQL over MCP:** the default `--sql read` keeps `session_db` from writing (one statement, a read-only transaction, and only queries that start by reading). On Postgres the statement runs as a role that may only read, and the advisory locks it takes are released when it returns (`GET_LOCK` on MySQL and MariaDB); where that role can't be made, the answer says so ([security model](security-model.md)). It still isn't a sandbox for hostile SQL: a `SECURITY DEFINER` function or `dblink` acts with other rights, and on MySQL the user may be one whose `SELECT` reads server files. Use `--sql off` where the caller isn't trusted with that.

**`session save`:** the scenario's expectations are the answers the app gave. A mistake the report showed and nobody fixed is saved as the expected behaviour. Review the file as you would generated code: compare each `expect`, `received` and `changes` with the requirement and tighten them (exact rows, the stub call's body), then run it.

## Tests written by an AI agent

An agent that misreads a requirement tends to misread it in the code and in the test, and the test passes. Contract checks and snapshots don't catch that: they compare the app with the spec and with itself. Before merging generated scenarios:

- Review the expected values against the acceptance criteria, not against the app's output.
- Treat snapshot updates (`-u`) and `gen` / `record` / `session save` output as code changes to be reviewed.
- Run them with [`--mutate`](#--mutate). It shows what a generated scenario exercises and doesn't check, which is hard to see in a review.
- Prefer assertions on what the requirement states (`db.changes()` with the exact rows, `toHaveReceived` with the exact payload) over `toMatchSnapshot` alone.
