# Stubs, contracts and protocols

[Documentation](README.md) · [README](../README.md)

How stubs for the services your app calls are checked against the provider's OpenAPI spec, generated from it, made to fail on purpose, and extended to GraphQL and gRPC; how calls to hosts written into the code are caught; and how a real service is recorded once and replayed. The basic `stub(name)` API is in [TypeScript API](api.md#stubname-the-services-the-app-calls).

## OpenAPI contracts for your app and for stubs

Point slicetest at OpenAPI 3.0 / 3.1 files and every scenario also checks its traffic against them, with no extra assertions:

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

These checks compare traffic with a spec; they don't prove behavior. For each one, what it catches and what it can't (a right-shaped but wrong value, request headers, a spec that has drifted from the service, …) is in [What the checks guarantee](guarantees.md).

At the end of the run, each stub with a spec reports which of the provider's operations the app called across all scenarios: its footprint on that API, for planning an upgrade or a switch of provider. Operations the provider marks `deprecated` are flagged, and on GitHub Actions they become a warning annotation and the list goes to the job summary:

```
slicetest: the app used 3 of 587 operations of stripe (specs/stripe.yaml), 1 deprecated
  POST /v1/charges           ⚠ deprecated
  POST /v1/payment_intents
  GET /v1/customers/{customer}
```

### `autoReply`: stubs generated from the provider's spec

Add `autoReply: true` to a stub with a spec, and calls that no route matches are answered with the provider's documented example, or with values built from the schema (formats such as `email` and `date-time`, enums, `minimum`, `allOf` are respected). Register routes only for what a scenario cares about; a registered route always wins.

```ts
stubs: [{ name: "stripe", openapi: "specs/stripe.yaml", autoReply: true }],
```

Calls answered this way have `call.fallback === true`. Paths that aren't in the spec still get a 501 and fail the scenario.

At the end of the run, slicetest prints which documented responses your scenarios actually produced, merged across workers and across TypeScript and YAML scenarios:

```
slicetest: OpenAPI coverage (openapi.yaml): 8/9 documented responses (89%)
  operations: 4 with a covered response, 0 with none yet. The full list: `openapi: { report: full }`, the HTML report (--report) or the GitHub job summary
```

The terminal shows only this summary by default, because on an API with hundreds of documented responses a line per operation pushes the failures of the run off the screen. The list, one line per operation with a ✓ or ✗ for each documented status, is in the HTML report (`--report <dir>`, then `npx slicetest show-report`) and in the GitHub job summary, and `openapi: { spec: "openapi.yaml", report: full }` prints it at the end of the run too:

```
slicetest: OpenAPI coverage (openapi.yaml): 8/9 documented responses (89%)
  GET    /health            200 ✓
  POST   /polls             201 ✓  400 ✓  502 ✓
  GET    /polls/{id}        200 ✓  404 ✗
  POST   /polls/{id}/votes  204 ✓  400 ✓  404 ✓
```

To fail a full run below a threshold, use `openapi: { spec: "openapi.yaml", minCoverage: 100 }`. The check uses the coverage ratio before rounding, including 0% when no documented responses were produced. With `fromApp`, a full run with a positive threshold also fails if it cannot collect the spec. A run filtered by file, `-t`, `--tag` or a shard reports available coverage as partial, is exempt from the threshold, and preserves the last full run’s data for `gen --uncovered`.

The example apps in `examples/` run every scenario against `examples/openapi.yaml` with `minCoverage: 100`, and their Slack calls against `examples/slack.openapi.yaml`.

### Streaming replies: `sse()`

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

### GraphQL: stubs that answer an operation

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

### Fault injection: `chaos()`

`chaos()` makes a stub misbehave for the rest of the scenario, to test retries, timeouts and fallbacks against the app's real HTTP client:

```ts
stub("payments").on("POST", "/charges").once().reply(201, { id: "ch_1" });
stub("payments").chaos({ failFirst: 2, statuses: [503] });   // 503, 503, then the real answer
await http.post("/orders", { ... });
expect(stub("payments")).toHaveReceivedTimes(3, "POST", "/charges");

stub("search").chaos({ errorRate: 0.3, networkErrorRate: 0.1, latency: [50, 300] });
```

Faulted calls don't use up `once()` / `times()` routes, so a retry gets the answer you registered. 429 and 503 come with `Retry-After: 1`. Random faults are drawn from a seeded generator: a failing scenario prints `chaos on search: …; 4 of 12 calls faulted. Replay with SLICETEST_CHAOS_SEED=1840211`, and running with that variable gives the same faults. `stub.faults()` lists the calls that faulted. YAML: `- chaos: payments` with `failFirst`, `errorRate`, `statuses`, `networkErrorRate`, `latency` and `seed`.

## gRPC: stubs, the app's own gRPC API, and `.proto` contracts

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
- **`.proto` checks.** A method that isn't in the files, a field the message doesn't have, a wrong type or an unknown enum value fails where it is written: `stub("billing").grpc(billing.v1.Billing/Charge): the answer doesn't match billing.v1.Payment: status: "DONE" isn't a value of billing.v1.ChargeStatus (…)`. What the app sends (its replies, its calls to stubs) is read on the wire, so an app built from a different `.proto` shows up: `app: gRPC orders.v1.Orders/PlaceOrder: amount: sent as length-delimited, but int64 is varint`. A call no route answers gets `UNIMPLEMENTED` and fails the scenario with the closest route and the first field that differs (`closest route gRPC billing.v1.Billing/Charge: json.total.amount: expected 1200, got 1000`), or the closest method when the name is wrong. What these checks can't see (statuses, missing fields, metadata) is in [What the checks guarantee](guarantees.md#grpc-proto-files).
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

The failure output lists the gRPC calls to the app (`orders.v1.Orders/PlaceOrder → UNAVAILABLE "billing: …" (12ms)`) and each stub call with its status and message, `trace()` has a `grpc` list and the stub calls as `gRPC <method>` with `grpcStatus`, and `--diagrams` draws both. In YAML, a stub step takes `grpc:` instead of `on`, with `reply: { message }` (or `stream`, `metadata`, `trailers`), `fail: UNAVAILABLE` or `fail: { status, message }`; a `grpc:` step calls the app; a received step takes `grpc:` instead of `call` (see [YAML scenarios](yaml-scenarios.md)). `protobufjs` (7.6.5 or later; 8.6.6 or later in 8.x) is an optional peer dependency, needed only when a config has `grpc`: `npm i -D protobufjs`.

## Hard-coded hosts: `hosts`

Stubs normally take over by giving the app their URL (`{{stub.github}}`) instead of the real one. When the URL is written in the code (`https://api.github.com`), or built into a framework (Spring Security's GitHub login), give the stub the hosts instead:

```yaml
stubs:
  - name: github
    hosts: [github.com]       # OAuth authorize and token endpoints
  - name: github-api
    hosts: [api.github.com]
```

The app is then started with `HTTPS_PROXY` / `HTTP_PROXY` pointing at slicetest and a certificate authority made for the run in the trust settings each runtime reads: `NODE_USE_ENV_PROXY` and `NODE_EXTRA_CA_CERTS` for Node (22.21+ / 24.5+), `SSL_CERT_FILE` / `REQUESTS_CA_BUNDLE` for Python, Ruby, Go and curl, and proxy and trust-store system properties in `JAVA_TOOL_OPTIONS` for the JVM (`HttpURLConnection`, `java.net.http.HttpClient`, Spring's `RestClient` and `RestTemplate`). Calls to those hosts reach the stub with their path and `Host` header, over HTTPS or HTTP; calls to other hosts go to the real ones, through the proxy slicetest's own environment names (`HTTPS_PROXY`, `NO_PROXY`, or [`network`](corporate-network.md)), and are listed in the failure output. The trust files also hold the CAs the machine already trusted (the files in `NODE_EXTRA_CA_CERTS` and `SSL_CERT_FILE`, the OS store, the JVM's trust store, `network.ca`), so a company proxy that inspects TLS still verifies: see [Corporate networks](corporate-network.md). Variables you set in `app.env` win over these, and `{{proxy.url}}`, `{{proxy.ca}}`, `{{proxy.bundle}}` and `{{proxy.truststore}}` are there for clients configured some other way.

`*.connpass.com` covers every subdomain (one stub for `findy.connpass.com`, `mercari.connpass.com`, …); the stub sees the `Host` header, so a reply can depend on it (`{{call.headers.host}}`, or `call.headers.host` in a reply function).

With `offline: true`, the app can only reach localhost and the stubs' hosts. A call anywhere else is refused and fails the scenario with the host's name, so a forgotten stub can't reach a real service unnoticed, and the first run tells you which hosts to add:

```
slicetest: offline: the app tried to reach api.lu.ma, which no stub answers. Add it to a stub's `hosts` (or remove `offline`).
```

Four or more subdomains of one domain are listed as the pattern that covers them (`*.connpass.com (134 hosts: …)`), which a stub's `hosts` takes as it is.

When a step fails first (the app turned the refusal into a 500, say), the scenario's diagnostics list the hosts under ``calls refused by `offline` ``.

Node apps also get a small preload (`NODE_OPTIONS=--require …`) that gives the proxy settings to `http.Agent`s that libraries make themselves (the Stripe SDK, many API clients), which `NODE_USE_ENV_PROXY` alone doesn't reach. Agents built on `agent-base` (`https-proxy-agent`, which `gaxios` and so `googleapis` and the Google Cloud clients use) are left as they are: they open their connections themselves, through `HTTPS_PROXY`. A client in any language that ignores proxy settings altogether goes straight to the real host; `offline` can't stop what doesn't pass through it.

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

## Recording a real service

A stub can also answer from recordings of the real service, the way VCR or Polly do, except that it works for an app in any language because the stub is a server. Give it the real base URL:

```ts
stubs: [{ name: "github", upstream: "https://api.github.com" }],
```

Record once, with real credentials in the app's environment:

```sh
SLICETEST_RECORD=github npx vitest     # or SLICETEST_RECORD=1 for every stub with an upstream
```

Calls no route matches are forwarded to `upstream` (under its path prefix, headers included; through `HTTPS_PROXY` or `network.proxy` behind a [company proxy](corporate-network.md)) and the answers are written to `recordings/github.yaml` (`recordings:` changes the path). Later runs replay them without touching the network. A request is identified by method, path, query and body (JSON key order and a multipart form's boundary don't matter; a compressed body is read, and matched, as what it holds); identical requests replay their recordings in the order they were made. Only `content-type`, `location`, `retry-after`, `link` and `etag` response headers are kept, and request headers are never stored, so tokens stay out of the file. Credentials sent in the query or the body (`api_key`, `key` in the query, `appid`, `access_token`, `client_secret`, `password`, signatures, …, names that end in them such as `bot_token`, and what [`redact`](configuration.md#secrets-in-output-redact) lists) are stored as `[redacted]` and match any value on replay, so the test environment's dummy key replays what the real key recorded. Credentials in the replies are stored as `[redacted]` too (strings only, so a reply keeps its types): during the recording run the app gets the real ones, on replay it gets the placeholder. A reply that isn't UTF-8 text (an image, a PDF) is stored as `base64:` and replayed byte for byte. Other values are stored as sent, so review the file before committing it.

### From a HAR file: `npx slicetest import`

No credentials at hand, or the call happens in a flow that's easier to click through? Save the network traffic as HAR (the browser's network panel: "Save all as HAR"; Charles, mitmproxy, Proxyman and Postman export it too) and import it:

```sh
npx slicetest import session.har                       # every stub with an upstream that the HAR has requests for
npx slicetest import session.har --stub stripe --upstream https://api.stripe.com
```

Requests under a stub's `upstream` become entries of its recordings file, in the same format and with the same filtering as recording: only the five response headers above, no request headers, the path relative to the upstream's. Preflights, aborted requests and binary responses are skipped, and the hosts it didn't import are listed. Entries already in the file aren't added twice.

A replay is the real service as it was when recorded. If the provider changes, the recording keeps passing: delete the file (or entries) and record again from time to time, and review the diff, or check the provider with a separate contract test. Credentials are replaced as when recording; other values are stored as sent.

Precedence is: registered route, then recording, then `autoReply`, then a 501 that says how to record the call. Replayed calls have `call.fallback === true`, and are checked against the provider's spec when the stub has one. To refresh recordings, delete the file (or the entries) and record again.
