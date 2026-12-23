// What parseScenarioFile tells the author about a step, pinned at its boundary: a step in, the
// message out (or the step back unchanged). It says nothing about how the parser is organised.
import { expect, test } from "vitest";
import { parse } from "yaml";
import { parseScenarioFile } from "../../src/scenario-yaml/parse.js";

const FILE = "s.scenario.yaml";
const document = (step: string) => `scenarios:\n  - name: a\n    steps:\n      - ${step}\n`;

/** The message a step is rejected with, without the `file:line: ` prefix; `undefined` when it parses. */
function rejection(step: string): string | undefined {
  try {
    parseScenarioFile(document(step), FILE);
    return undefined;
  } catch (e) {
    const message = (e as Error).message;
    const prefix = `${FILE}:4: `;
    if (!message.startsWith(prefix)) throw new Error(`unexpected prefix on ${JSON.stringify(message)}`);
    return message.slice(prefix.length);
  }
}

const E = (step: string, message: string): [string, string] => [step, message];

const REJECTED: [string, string][] = [
  // the step as a whole
  E(`just text`, "a step must be a mapping, e.g. `- request: GET /health`"),
  E(`{ name: x }`, "a step needs one of: stub, request, submit, insert, sql, db, received, grpc, changes, log, checkpoint, set, order, snapshot, mail, make, chaos, use"),
  E(`{ request: GET /, sql: select 1 }`, "a step can only be one of request / sql"),
  E(`{ request: GET /, wat: 1 }`, "unknown key \"wat\" in a request step (allowed: request, name, headers, query, json, form, multipart, body, graphql, follow, auth, webhook, concurrency, expect, capture, within, every, timeout)"),

  // changes
  E(`{ changes: { t: { inserted: 1 } }, ignore: 5 }`, "`ignore` must be a list of columns or tables, e.g. [updated_at, sessions.*]"),
  E(`{ changes: [a] }`, "`changes:` must map table names to { inserted, updated, deleted }"),
  E(`{ changes: { t: 1 } }`, "changes of \"t\" must be a mapping such as { inserted: 1 }"),
  E(`{ changes: { t: { added: 1 } } }`, "unknown key \"added\" in changes of \"t\" (allowed: inserted, updated, deleted)"),
  E(`{ changes: { t: { inserted: -1 } } }`, "t.inserted must be a count or a list of rows"),

  // mail
  E(`{ mail: [a] }`, "`mail:` must be a mapping such as { to: alice@example.com, subject: Welcome } ({} for any)"),
  E(`{ mail: { subjct: Hi } }`, "unknown key \"subjct\" in mail (allowed: to, from, subject, text, html)"),
  E(`{ mail: {}, times: -1 }`, "`times` must be a non-negative number"),

  // submit
  E(`{ submit: false }`, "`submit:` names the button to press (its text), or is `true` for the form's only button"),
  E(`{ submit: Go, form: -1 }`, "`form` is the form's id or name, or its position on the page (0 for the first)"),
  E(`{ submit: Go, fields: [a] }`, "`fields` must map field names to values, e.g. { email: a@b.test }"),
  E(`{ submit: Go, fields: { a: { b: 1 } } }`, "field \"a\" must be a string, number, true / false, a list, or a file ({ file: path } or { content, filename })"),

  // use
  E(`{ use: 5 }`, "`use:` names a step list from `define:`"),
  E(`{ use: x, with: [a] }`, "`with` maps params to values, e.g. { email: a@b.test }"),

  // order
  E(`{ order: [a] }`, "`order:` lists at least two calls, e.g. [\"stripe POST /v1/charges\", \"mail POST /send\"]"),
  E(`{ order: [bad, "mail POST /send"] }`, "\"bad\" should be \"<stub> METHOD /path\" (e.g. \"mail POST /send\"), or \"<stub> package.Service/Method\" for a gRPC stub"),
  E(`{ order: [5, "mail POST /send"] }`, "each `order` entry is \"<stub> METHOD /path\", { stub, call, when } or { stub, grpc, when }"),
  E(`{ order: [{ stub: s, call: POST /y, wat: 1 }, "mail POST /send"] }`, "unknown key \"wat\" in an order entry (allowed: stub, call, grpc, when)"),
  E(`{ order: [{ call: POST /y }, "mail POST /send"] }`, "an order entry needs `stub`"),
  E(`{ order: [{ stub: s }, "mail POST /send"] }`, "an order entry needs one of `call` (POST /path) or `grpc` (package.Service/Method)"),
  E(`{ order: [{ stub: s, grpc: Charge }, "mail POST /send"] }`, "an order entry's `grpc` is a method such as billing.v1.Billing/Charge, got \"Charge\""),
  E(`{ order: [{ stub: s, call: nope }, "mail POST /send"] }`, "an order entry's `call` must look like \"POST /path\", got \"nope\""),
  E(`{ order: [{ stub: s, call: POST /y, when: 5 }, "mail POST /send"] }`, "`when` in an order entry must be a mapping"),
  E(`{ order: [{ stub: s, call: POST /y, when: { metadata: {} } }, "mail POST /send"] }`, "unknown key \"metadata\" in when (allowed: query, headers, json, form, body, variables)"),
  E(`{ order: [{ stub: s, grpc: a.B/C, when: { query: {} } }, "mail POST /send"] }`, "unknown key \"query\" in when (allowed: json, metadata)"),
  E(`{ order: ["mail POST /send", "a POST /x"], within: 0 }`, "`within` must be a positive number of milliseconds"),

  // set, checkpoint, snapshot
  E(`{ set: {} }`, "`set:` maps variable names to values, e.g. { orderId: \"{{$uuid}}\" }"),
  E(`{ set: { "a-b": 1 } }`, "\"a-b\" isn't a variable name (letters, digits and _)"),
  E(`{ checkpoint: 1 }`, "use `checkpoint: true`"),
  E(`{ snapshot: 1 }`, "use `snapshot: true`"),
  E(`{ snapshot: true, mask: [1] }`, "`mask:` must be a list of keys, e.g. [token]"),

  // a step whose value is a name
  E(`{ log: 5 }`, "`log:` must be a non-empty string"),
  E(`{ sql: "" }`, "`sql:` must be a non-empty string"),

  // options several kinds share
  E(`{ sql: select 1, within: -1 }`, "`within` must be a positive number of milliseconds"),
  E(`{ request: GET /, expect: { events: [1] } }`, "`expect.events` is a list of events, each a subset of { event, data, id }: [{ event: message_stop }]"),
  E(`{ request: GET /, expect: { cookies: [a] } }`, "`expect.cookies` maps cookie names to attributes ({ sid: { httpOnly: true } }), {} for any value, or null for a cookie that must not be set"),
  E(`{ request: GET /, expect: { duration: -1 } }`, "`expect.duration` is a number of milliseconds (at most), or a matcher such as { $lt: 200 }"),
  E(`{ request: GET /, capture: { a: 1 } }`, "capture \"a\" must be a path such as json.id"),
  E(`{ request: GET /, capture: [a] }`, "`capture` must be a mapping"),
  E(`{ request: GET /, expect: { wat: 1 } }`, "unknown key \"wat\" in expect (allowed: status, statuses, headers, json, text, html, queries, schema, duration, cookies, events)"),
  E(`{ request: GET /, expect: [a] }`, "`expect` must be a mapping"),
  E(`{ request: GET /, expect: { schema: 5 } }`, "`expect.schema` is a JSON Schema, or a file such as openapi.yaml#/components/schemas/Poll"),
  E(`{ stub: s, on: GET /x, when: { wat: 1 }, reply: {} }`, "unknown key \"wat\" in when (allowed: query, headers, json, form, body, variables)"),
  E(`{ stub: s, on: GET /x, when: [a], reply: {} }`, "`when` must be a mapping"),
  E(`{ grpc: Charge }`, "`grpc` is a method written package.Service/Method, e.g. `grpc: billing.v1.Billing/Charge`; got \"Charge\""),
  E(`{ stub: s, grpc: Charge, reply: { message: {} } }`, "`grpc` is a method written package.Service/Method, e.g. `grpc: billing.v1.Billing/Charge`; got \"Charge\""),
  E(`{ stub: s, on: GET /x, graphql: 5, reply: {} }`, "`graphql` is the operation's name, e.g. `graphql: GetUser`"),
  E(`{ stub: s, on: GET /x, when: { variables: {} }, reply: {} }`, "`when.variables` needs `graphql: <operation>`"),

  // stub
  E(`{ stub: s, reply: {} }`, "a stub step needs one of `on` (e.g. `on: POST /hook`), `graphql` (e.g. `graphql: GetUser`) or `grpc` (e.g. `grpc: billing.v1.Billing/Charge`)"),
  E(`{ stub: s, on: nope, reply: {} }`, "`on` must look like \"POST /path\", got \"nope\""),
  E(`{ stub: s, on: GET /x, fail: UNAVAILABLE }`, "`fail` answers a gRPC method with an error status: use it with `grpc: package.Service/Method`, or reply with an HTTP status"),
  E(`{ stub: s, on: GET /x }`, "a stub step needs exactly one of reply / sequence / networkError"),
  E(`{ stub: s, on: GET /x, reply: { wat: 1 } }`, "unknown key \"wat\" in reply (allowed: status, headers, body, file, sse, data, errors)"),
  E(`{ stub: s, on: GET /x, reply: { file: 5 } }`, "`file` is a path relative to the scenario file, e.g. fixtures/charge.json"),
  E(`{ stub: s, on: GET /x, reply: { file: a.json, body: x } }`, "a reply has `file` instead of `body`, `sse`, `data` or `errors`"),
  E(`{ stub: s, on: GET /x, reply: { data: {} } }`, "`data` and `errors` answer a GraphQL operation: use them with `graphql: <operation>`, or send `body`"),
  E(`{ stub: s, graphql: Q, reply: { data: {}, body: x } }`, "a GraphQL reply has `data` / `errors`, not `body` or `sse`"),
  E(`{ stub: s, graphql: Q, reply: { errors: [1] } }`, "`errors` must be a list of messages or { message, path, extensions }"),
  E(`{ stub: s, on: GET /x, reply: { body: x, sse: [{ data: y }] } }`, "a reply has either `body` or `sse`, not both"),
  E(`{ stub: s, on: GET /x, reply: { sse: [{ event: start }] } }`, "`sse` must be a list of events such as { event: message_start, data: { ... } }"),
  E(`{ stub: s, on: GET /x, sequence: [] }`, "`sequence` must be a non-empty list of responses"),
  E(`{ stub: s, on: GET /x, sequence: [{ file: 5 }] }`, "`file` is a path relative to the scenario file, e.g. fixtures/charge.json"),
  E(`{ stub: s, on: GET /x, reply: {}, times: -1 }`, "`times` must be a non-negative number"),
  E(`{ stub: s, on: GET /x, reply: {}, delay: -1 }`, "`delay` must be a non-negative number"),
  E(`{ stub: s, on: GET /x, reply: {}, optional: 1 }`, "`optional` must be true or false"),

  // gRPC stub
  E(`{ stub: s, grpc: a.B/C }`, "a gRPC stub step needs exactly one of reply / sequence / fail / networkError"),
  E(`{ stub: s, grpc: a.B/C, reply: 5 }`, "each gRPC answer is a mapping such as { message: { id: ch_1 } }, { stream: [...] } or { fail: UNAVAILABLE }"),
  E(`{ stub: s, grpc: a.B/C, reply: { wat: 1 } }`, "unknown key \"wat\" in a gRPC reply (allowed: message, stream, metadata, trailers, interval, fail)"),
  E(`{ stub: s, grpc: a.B/C, reply: { message: {}, stream: [] } }`, "a gRPC answer has `message` or `stream`, not both"),
  E(`{ stub: s, grpc: a.B/C, reply: { stream: 5 } }`, "`stream` is a list of messages"),
  E(`{ stub: s, grpc: a.B/C, reply: { fail: UNAVAILABLE, message: {} } }`, "a gRPC answer has `message` or `fail`, not both"),
  E(`{ stub: s, grpc: a.B/C, reply: { fail: 99 } }`, "`fail` is a gRPC status such as UNAVAILABLE or NOT_FOUND (or { status, message }), got 99"),
  E(`{ stub: s, grpc: a.B/C, reply: { interval: -1, message: {} } }`, "`interval` is the milliseconds between the messages of `stream`"),
  E(`{ stub: s, grpc: a.B/C, reply: { message: {}, metadata: { a: [1] } } }`, "`metadata` maps names to strings"),
  E(`{ stub: s, grpc: a.B/C, fail: { status: UNAVAILABLE, reason: x } }`, "unknown key \"reason\" in fail (allowed: status, message, metadata, trailers)"),
  E(`{ stub: s, grpc: a.B/C, sequence: [] }`, "`sequence` must be a non-empty list of answers"),
  E(`{ stub: s, grpc: a.B/C, sequence: 5 }`, "`sequence` must be a non-empty list of answers"),
  E(`{ stub: s, grpc: a.B/C, reply: { message: {} }, times: -1 }`, "`times` must be a non-negative number"),
  E(`{ stub: s, grpc: a.B/C, reply: { message: {} }, delay: -1 }`, "`delay` must be a non-negative number"),
  E(`{ stub: s, grpc: a.B/C, reply: { message: {} }, optional: 1 }`, "`optional` must be true or false"),

  // request
  E(`{ request: nope }`, "`request` must look like \"POST /path\", got \"nope\""),
  E(`{ request: POST /, json: {}, form: {} }`, "use only one of json / form / multipart / body / graphql"),
  E(`{ request: POST /, multipart: [a] }`, "`multipart` maps field names to values, e.g. { name: ada, avatar: { file: ada.png } }"),
  E(`{ request: POST /, multipart: { a: { wat: 1 } } }`, "unknown key \"wat\" in multipart field \"a\" (allowed: file, content, filename, type)"),
  E(`{ request: POST /, multipart: { a: { file: x, content: y } } }`, "multipart field \"a\" needs one of `file` (a path relative to the scenario file) or `content`"),
  E(`{ request: POST /, multipart: { a: null } }`, "multipart field \"a\" has no value"),
  E(`{ request: POST /, graphql: 5 }`, "`graphql` is the query, or { query, variables, operationName }"),
  E(`{ request: POST /, webhook: [a] }`, "`webhook` must be a mapping such as { provider: stripe, secret: whsec_test }"),
  E(`{ request: POST /, webhook: { wat: 1 } }`, "unknown key \"wat\" in webhook (allowed: provider, secret, event, stale, invalidSignature, url)"),
  E(`{ request: POST /, webhook: { provider: stripe } }`, "`webhook.secret` is required: the signing secret the app is configured with"),
  E(`{ request: POST /, webhook: { provider: nope, secret: s } }`, "`webhook.provider` must be one of stripe, github, slack, shopify, standard, line, paddle, linear, gitlab, zoom, twitch, twilio, typeform, notion, bitbucket, intercom or { header, prefix, encoding }"),
  E(`{ request: GET /, auth: 5 }`, "`auth` must be true or the token's claims, e.g. { sub: u1, roles: [admin] }"),
  E(`{ request: GET /, concurrency: 0 }`, "`concurrency` must be a positive whole number"),
  E(`{ request: GET /, timeout: 0 }`, "`timeout` must be a positive number of milliseconds"),
  E(`{ request: GET /, every: 0, within: 10 }`, "`every` must be a positive number of milliseconds"),
  E(`{ request: GET /, every: 10 }`, "`every` sets the pause between attempts of a `within` step; add `within: <ms>`"),
  E(`{ request: GET /, within: 10, concurrency: 2 }`, "`within` repeats one request until it passes; it can't be combined with `concurrency`"),
  E(`{ request: GET /, expect: { queries: -1 } }`, "`expect.queries` is the most SQL statements the request may run, e.g. 3"),
  E(`{ request: GET /, concurrency: 2, expect: { queries: 1 } }`, "`expect.queries` can't be used with `concurrency`"),
  E(`{ request: GET /, expect: { status: nope } }`, "`expect.status` is a code (201), a class (2xx) or a list of them, got \"nope\""),
  E(`{ request: GET /, expect: { status: [] } }`, "`expect.status` is a code (201), a class (2xx) or a list of them, got []"),
  E(`{ request: GET /, concurrency: 2, capture: { a: json.a } }`, "`capture` can't be used with `concurrency`: there is more than one response"),
  E(`{ request: GET /, expect: { statuses: { 200: 1 } } }`, "`expect.statuses` needs `concurrency`"),
  E(`{ request: GET /, concurrency: 2, expect: { statuses: { ok: 2 } } }`, "`expect.statuses` maps status codes or classes to counts, e.g. { 201: 1, 409: 9 } or { 2xx: 1, 4xx: 9 }"),

  // insert, make
  E(`{ insert: t }`, "an insert step needs `rows` (a mapping or a list of mappings)"),
  E(`{ make: t, rows: 5 }`, "`rows` must be a mapping or a list of mappings"),
  E(`{ make: t, count: 0 }`, "`count` must be a positive whole number"),
  E(`{ make: t, count: 2, rows: [{}] }`, "use either `count` or a list of `rows`"),

  // gRPC call
  E(`{ grpc: a.B/C, metadata: { a: [1] } }`, "`metadata` maps names to strings, e.g. { authorization: Bearer t }"),
  E(`{ grpc: a.B/C, timeout: 0 }`, "`timeout` must be a positive number of milliseconds"),
  E(`{ grpc: a.B/C, every: 0, within: 10 }`, "`every` must be a positive number of milliseconds"),
  E(`{ grpc: a.B/C, every: 10 }`, "`every` sets the pause between attempts of a `within` step; add `within: <ms>`"),
  E(`{ grpc: a.B/C, expect: { status: 404 } }`, "`expect.status` is a gRPC status such as OK or NOT_FOUND (or its code), got 404"),
  E(`{ grpc: a.B/C, expect: { messages: 5 } }`, "`expect.messages` is the list of reply messages of a stream"),

  // chaos
  E(`{ chaos: s, errorRate: 2 }`, "`errorRate` must be a number between 0 and 1"),
  E(`{ chaos: s, networkErrorRate: 2 }`, "`networkErrorRate` must be a number between 0 and 1"),
  E(`{ chaos: s, failFirst: 1.5 }`, "`failFirst` must be a whole number"),
  E(`{ chaos: s, statuses: [200] }`, "`statuses` must be a list of 4xx/5xx codes, e.g. [503], or of gRPC statuses for a gRPC stub, e.g. [UNAVAILABLE]"),
  E(`{ chaos: s, latency: x }`, "`latency` must be milliseconds or [min, max]"),

  // log, received
  E(`{ log: x, from: 5 }`, "`from` must be a service name"),
  E(`{ received: s, call: nope }`, "`call` must look like \"POST /path\", got \"nope\""),
  E(`{ received: s, call: GET /x, graphql: Q }`, "a received step takes one of `call`, `graphql` or `grpc`"),
  E(`{ received: s, times: -1 }`, "`times` must be a non-negative number"),
  E(`{ received: s, graphql: 5 }`, "`graphql` is the operation's name, e.g. `graphql: GetUser`"),
];

test.each(REJECTED)("rejects %s", (step, message) => {
  expect(rejection(step)).toBe(message);
});

// The tail is the JavaScript engine's own wording, which differs between the Node.js versions supported.
test("rejects a `log` that isn't a regular expression, with the engine's reason", () => {
  expect(rejection(`{ log: "(" }`)).toMatch(/^`log` must be a regular expression: /);
});

/** Steps that are fine. They come back as written, with the line they are on. */
const ACCEPTED = [
  `{ request: GET /health }`,
  `{ request: POST /orders, json: { a: 1 }, auth: { sub: u1 }, expect: { status: [201, 2xx], json: { id: { $type: string } }, duration: { $lt: 200 }, queries: 3 }, capture: { id: json.id }, name: place }`,
  `{ request: POST /hook, body: raw, webhook: { provider: stripe, secret: whsec_test } }`,
  `{ request: POST /up, multipart: { name: ada, avatar: { file: ada.png }, note: { content: hi, filename: n.txt } } }`,
  `{ request: POST /graphql, graphql: { query: "{ a }", variables: { b: 1 } } }`,
  `{ request: GET /jobs/1, within: 1000, every: 50, expect: { status: 200 } }`,
  `{ request: GET /, concurrency: 5, expect: { statuses: { 2xx: 1, 4xx: 4 } } }`,
  `{ submit: Sign in, form: 0, fields: { email: a@b.test, remember: true, tags: [a, 1] }, expect: { status: 302 } }`,
  `{ stub: pay, on: POST /charges, when: { json: { amount: 1 } }, reply: { status: 201, body: { id: ch_1 } }, times: 2, delay: 5, optional: true }`,
  `{ stub: pay, on: GET /x, sequence: [{ status: 500 }, { body: ok }] }`,
  `{ stub: pay, on: GET /x, networkError: true }`,
  `{ stub: pay, on: GET /s, reply: { sse: [{ event: a, data: { b: 1 } }] } }`,
  `{ stub: pay, on: GET /f, reply: { file: fixtures/charge.json } }`,
  `{ stub: gh, graphql: GetUser, when: { variables: { id: 1 } }, reply: { data: { user: null }, errors: [boom] } }`,
  `{ stub: billing, grpc: billing.v1.Billing/Charge, when: { json: { a: 1 }, metadata: { m: v } }, reply: { message: { ok: true }, metadata: { a: b }, trailers: { c: d } } }`,
  `{ stub: billing, grpc: billing.v1.Billing/Watch, reply: { stream: [{ a: 1 }], interval: 10, fail: { status: UNAVAILABLE, message: lost } } }`,
  `{ stub: billing, grpc: billing.v1.Billing/Refund, fail: NOT_FOUND }`,
  `{ stub: billing, grpc: billing.v1.Billing/Charge, sequence: [{ fail: 14 }, { message: { id: a } }] }`,
  `{ grpc: orders.v1.Orders/Place, message: { amount: 1 }, metadata: { authorization: t }, timeout: 1000, expect: { status: OK, messages: [{}], duration: 500 }, capture: { id: message.id }, within: 100, every: 10 }`,
  `{ received: pay, call: POST /charges, when: { json: { amount: 1 } }, times: 1, within: 100 }`,
  `{ received: gh, graphql: GetUser }`,
  `{ received: billing, grpc: billing.v1.Billing/Charge, times: 1 }`,
  `{ order: ["pay POST /charges", { stub: mail, call: POST /send, when: { json: { to: a@b.test } } }, { stub: billing, grpc: a.B/C, when: { metadata: { m: v } } }], within: 100 }`,
  `{ insert: users, rows: [{ id: 1 }], capture: { id: id } }`,
  `{ make: users, count: 3, rows: { name: ada } }`,
  `{ sql: select 1, params: [1], expect: { rows: [{ a: 1 }], count: 1 }, within: 10 }`,
  `{ db: users, where: { id: 1 }, orderBy: [id], expect: { count: 1 } }`,
  `{ changes: { users: { inserted: 1, updated: [{ a: 1 }], deleted: 0 } }, ignore: [updated_at], within: 10 }`,
  `{ log: "ready \\\\d+", from: worker, within: 100 }`,
  `{ mail: { to: a@b.test, subject: { $regex: Hi } }, times: 1, within: 100, capture: { link: links.0 } }`,
  `{ chaos: pay, failFirst: 2, errorRate: 0.5, statuses: [503], networkErrorRate: 0.1, latency: [1, 5], seed: 7 }`,
  `{ chaos: billing, statuses: [UNAVAILABLE, INTERNAL] }`,
  `{ set: { orderId: "{{$uuid}}" } }`,
  `{ checkpoint: true }`,
  `{ snapshot: true, mask: [token] }`,
  `{ use: login, with: { email: a@b.test } }`,
];

test.each(ACCEPTED)("accepts %s as written", (step) => {
  const parsed = parseScenarioFile(`define:\n  login:\n    params: [email]\n    steps: [{ checkpoint: true }]\n${document(step)}`, FILE);
  const written = parse(step) as Record<string, unknown>;
  expect(parsed.scenarios[0]!.steps[0]).toEqual({ ...written, line: 8 });
});

test("one scenario written at the top of a file is told where it goes", () => {
  expect(() => parseScenarioFile("name: create\nsteps:\n  - checkpoint: true\n", FILE)).toThrow(
    'unknown top-level key "name" (expected scenarios, setup, define). A file holds a list of scenarios: `scenarios:`, then `- name:` with its `steps:` under it',
  );
});
