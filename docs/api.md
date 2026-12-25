# TypeScript API

[Documentation](README.md) · [README](../README.md)

What a TypeScript scenario can use: the HTTP client, the database helpers, stubs, matchers, other processes and containers, mail, tokens, webhooks, snapshots and reports. Stubs checked against a provider's spec, GraphQL, gRPC, hard-coded hosts and recordings are in [Stubs, contracts and protocols](stubs-and-contracts.md). The same features are available as YAML steps ([YAML scenarios](yaml-scenarios.md)).

Every scenario receives `{ http, db, stub, app, service }`. A scenario from `slicetest/browser` also receives a Playwright `page`: see [Browser scenarios](browser.md).

## `http` — talk to the app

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

### Forms: `http.submit()`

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

## `db` — arrange and inspect the real database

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

### `db.make()` — rows from the schema, not from fixtures

Give only the columns the scenario is about. slicetest reads the table's definition and fills in the rest: a value of each required column's type, the first allowed value for enums and `CHECK (status IN (...))`, and a parent row for every required foreign key, made the same way.

```ts
const order = await db.make("orders", { status: "paid" });   // also creates the customer and the product it references
await db.makeMany("votes", 3, { poll_id: order.poll_id });
await db.makeMany("users", 2, (i) => ({ name: `user ${i}` }));
```

Generated values are numbered per scenario (`title-1`, `orders-2@example.test`, UUIDs, dates from 2026-01-01), so they are unique and identical on every run, which keeps `trace()` snapshots stable. Works the same on Postgres, MySQL and SQLite. When a column needs a value slicetest can't guess (a custom type, a check it can't satisfy), the error names the column to pass.

The generated dates are fixed, not the clock's: a `timestamp` column `make` fills starts at 2026-01-01, while a column the database fills itself (`DEFAULT now()`) gets the time of the insert, which is later. Rows made with `make` and rows the app writes can therefore sort the opposite way to what the order of creation suggests (an `ORDER BY created_at DESC` puts a made row last). Pass the timestamps you sort by (`created_at: new Date()`) to `make` when a scenario depends on that order, or set `db: { factory: { epoch: "now" } }`: the generated dates then count from the moment of each `make` (`+1 s`, `+2 s`, …) and follow what the database wrote. They differ from run to run then, so leave the setting off where a `trace()` snapshot holds a made date. `epoch` also takes a date (`"2026-06-01"`) to move the fixed start. Prisma's `@updatedAt` has no database default, so it is filled by `make` and is the usual case.

### `db.changes()` — assert on everything the app wrote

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

### `db.queries()` — the SQL the app ran, from any language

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

## `stub(name)` — fake the services the app calls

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

Form-encoded bodies (Stripe, Twilio, OAuth token requests) are parsed into `call.form`, with bracket keys nested the way those providers read them: `metadata[order]=7&items[0][price]=p_1` is `{ metadata: { order: "7" }, items: [{ price: "p_1" }] }`. `form` conditions match a subset of it, and numbers and booleans compare with the strings sent. `multipart/form-data` bodies are read the same way, with each file as `{ filename, type, size, text }` (`text` for text, JSON, XML and CSV files), so `form: { avatar: { filename: "a.png", type: "image/png" } }` checks an upload the app passed on. A body sent with `Content-Encoding` (`gzip`, `deflate`, `br`, `zstd`) is decompressed first, so `call.body`, `json` and `form` hold what it says.

Later routes win. `path` may also be a RegExp, and `method` may be `*`. A `*` segment matches the rest of the path, slashes included, as in Express (`/bucket/*` for `PUT /bucket/photos/2026/a.png`, `/v1/*/items`), and the part it matched is `call.params["*"]`. A path with a space or non-ASCII characters (`/検索/:word`) matches what the app sends percent-encoded. A query written into the path (`on("GET", "/search?q=tea")`, also in `calls()`, `toHaveReceived()` and YAML stubs) is a condition on those parameters, like `query: { q: "tea" }`; other parameters may come along. A list matches a repeated parameter's values in order: `query: { ids: ["1", "2"] }` for `?ids=1&ids=2`. Unanswered calls get a `501` and fail the scenario, with the closest route and why it didn't match (`stub.explain(call)`).

## Matchers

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

## Services: workers and other processes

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

A service that needs the app's address, such as a frontend dev server that forwards `/api` to it, names `{{app.url}}` (or `{{app.port}}`) in its `command` or `env`. Such a service starts after the app instead of before it, and the app keeps its port when it restarts, so the address stays valid. The [browser scenarios](browser.md#where-the-page-goes-browserurl) page has an example.

```ts
scenario("uploading an image queues a thumbnail job", async ({ http, db, service }) => {
  await http.post("/images", { url: "https://example.com/cat.png" });

  await service("worker").waitForLog(/thumbnail \d+ done/);   // this scenario's output only
  await expect(db).toHaveRow("images", { thumbnail_ready: true });
});
```

`waitForLog(pattern, timeout = 5000)` resolves with the matching line and also works on `app`. In YAML: `- log: thumbnail \d+ done` with `from: worker` and `within: <ms>`.

## Containers: Redis, search, S3 and other dependencies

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

## Races: many requests at once

Double bookings, lost updates and duplicate charges only show up when requests overlap. `http.concurrently(n, send)` prepares `n` requests and releases them together, against the real database, and `toHaveStatuses` checks how they were answered:

```ts
scenario("ten people booking the same seat: one gets it", async ({ http, db }) => {
  const responses = await http.concurrently(10, () => http.post("/bookings", { seat: 7 }));
  expect(responses).toHaveStatuses({ 201: 1, 409: 9 });
  await expect(db).toHaveRow("bookings", { seat: 7 }, 1);
});
```

`send` gets the request's index, for variations. When the counts are off, the failure shows one response per status. In YAML, `concurrency: 10` on a `request` step does the same, with `expect: { statuses: { 201: 1, 409: 9 } }`.

## Mail: catch what the app sends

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

## Auth: a real OpenID issuer, tokens with any claims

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

For libraries that don't take an issuer URL: `{{auth.publicKey}}` is the signing key as a PEM public key, and `auth.jwks` the JWKS document, for a stub to serve at the provider's own URL (a stub for `api.clerk.com` serves it at `/v1/jwks` already: see [Clerk](frameworks.md#clerk)).

In YAML, `auth` on a `request` step sends `Authorization: Bearer` with those claims (`auth: true` for the defaults):

```yaml
- request: GET /me
  auth: { sub: alice, roles: [admin] }
  expect: { status: 200 }
```

## Webhooks: deliveries signed like the provider's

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

## Asynchronous side effects

If the app does work in the background (a job queue, a fire-and-forget webhook), wait for the effect with Vitest's own helpers. slicetest doesn't need its own:

```ts
await vi.waitFor(() => expect(stub("mail")).toHaveReceived("POST", "/send"));
await expect.poll(() => db.count("jobs", { status: "done" })).toBe(1);
```

In YAML, add `within: <ms>` to a `db`, `sql`, `received` or `changes` step.

## Snapshot the whole scenario: `trace()`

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

## Sequence diagrams of every scenario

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

## HTML report of a run: `--trace` and `--report`

`npx slicetest --report out/report` (or `SLICETEST_REPORT=out/report` with Vitest) writes `out/report/index.html` when the run ends: one self-contained file you can open from disk, attach to a CI run or send to a colleague. `npx slicetest --trace on` writes to `slicetest-report/`. Use `--trace retain-on-failure` for CI, and `npx slicetest show-report [directory]` to open a saved run.

- **Every scenario, in order.** Failed ones are open, with the failure's message, and the filter at the top narrows the list by name, file or status. Each scenario shows its requests to the app and the calls the app made to stubs (and gRPC), laid out on one time line, so a stub call sits inside the request that caused it. Open a call for its headers and bodies.
- **Step details.** Open a YAML step to see its source line, calls, SQL, mail, logs and database changes within the step. TypeScript records the same details per HTTP or gRPC call. Overlapping calls share a window, and background work can arrive outside the step that started it. SQL requires `db.queries`.
- **What it changed.** The tables and rows the scenario inserted, updated and deleted, the mail the app sent, the app's output, and for a failure the same text slicetest prints under it.
- **Secrets stay hidden.** Everything in it has been through the run's [`redact`](configuration.md#secrets-in-output-redact) settings, the same as the failure output. `docs/guarantees.md` lists what redaction can't hide; treat the page like a CI log.
- **Run results.** Filter by scenario, file or tag. The summary shows failures, skipped tests, tests that passed on retry, and OpenAPI coverage when configured. `trace.json` contains the report with `schemaVersion: 1`.
- **Nothing is fetched, nothing runs from the data.** The page has no external resources, text from the app is escaped, and a content security policy allows only the page's own script (which only adds the filter). Without JavaScript the page is still readable.

The directory is emptied of the earlier run's records when a run starts, so the page holds that run's scenarios. A run that covers part of the suite (a file, `--name`, `--tag`, `--failed`) reports only what ran. The report keeps the first 250 steps per scenario and the latest 500 activity entries. Displayed request and response bodies and DB sections are capped at 20,000 characters, and displayed log, mail and SQL events at 2,000 characters. Step errors are capped at 5,000 characters, application output at 40,000 and failure diagnostics at 60,000. The trace takes an extra pair of database snapshots for each recorded step when a database is enabled.

![A failed login step with masked app output and the database changes](images/trace-report.webp)

## Scenarios

```ts
scenario("name", async ({ http, grpc, db, stub, app, service, container, trace, diagram }) => { ... }, timeoutMs?);
scenario("refunds a charge", async (ctx) => { ... }, { tags: ["payments", "slow"], timeout: 10_000 });
scenario.only / scenario.skip / scenario.todo
scenario.each([{ choice: "a", status: 204 }, { choice: "x", status: 400 }])(
  "voting $choice returns $status",
  async ({ choice, status }, { http }) => { ... },
);
```

Scenarios in one file share an app and a database, so they always run one at a time; `.concurrent` is rejected. Test files do run in parallel, one database per Vitest worker and their own stubs and app process, and requests inside one scenario can overlap (`http.concurrently`): [what is shared and what isn't](state-isolation.md#running-in-parallel).

`scenario.skipIf(condition)` and `scenario.runIf(condition)` take the same arguments as `scenario` and register it as skipped, so the summary shows it, when the condition says so: `scenario.skipIf(!process.env.STRIPE_KEY)("charges a real card", async (ctx) => { ... })`. In YAML, `skip: true` skips a scenario, `skipIf: { env: CI }` skips it when that environment variable is set and not empty, and `runIf: { env: STRIPE_KEY }` runs it only then; both take `equals: prod` to compare the value instead (`runIf: { env: STAGE, equals: prod }`), and a scenario with `only` that a condition leaves out is skipped like any other.

Tags select scenarios across files: `npx slicetest --tag smoke` (repeat `--tag` for any of several, `--tag '!slow'` to leave some out), or `SLICETEST_TAGS=smoke,!slow npx vitest` with your own Vitest config. Scenarios a filter leaves out are reported as skipped. In YAML, `tags: [smoke, payments]` on a scenario.
