import { expect, test } from "vitest";
import { resolveOptions } from "../../src/config/config.js";
import { REDACTED, Redactor } from "../../src/reporting/redact.js";
import { redactRequest } from "../../src/stubs/recording.js";

// Built here: a literal token in the file trips secret scanners.
const part = (text: string) => Buffer.from(text).toString("base64url");
const jwt = [part('{"alg":"RS256"}'), part('{"sub":"u1","exp":1}'), part("signature")].join(".");

test("by default, credential keys are redacted at any depth, and other values are left alone", () => {
  const r = Redactor.from(undefined);
  expect(r.value({ id: 7, key: "poll-a", user: { password: "hunter2", accessToken: "abc", newPassword: "x1", note: "hi" }, items: [{ client_secret: "s3" }], token: null })).toEqual({
    id: 7,
    // A bare `key` in a body is usually data.
    key: "poll-a",
    user: { password: REDACTED, accessToken: REDACTED, newPassword: REDACTED, note: "hi" },
    items: [{ client_secret: REDACTED }],
    token: null,
  });
});

test("an object or number under a credential key is redacted whole", () => {
  expect(Redactor.from(undefined).value({ secret: { a: "b" }, password: 1234 })).toEqual({ secret: REDACTED, password: REDACTED });
});

test("token-shaped values are redacted wherever they are", () => {
  const r = Redactor.from(undefined);
  expect(r.value({ note: `see ${jwt}` })).toEqual({ note: `see ${REDACTED}` });
  expect(r.text("sending Bearer 9f8a7b6c5d4e3f2a1b0c to billing")).toBe(`sending Bearer ${REDACTED} to billing`);
  expect(r.text("Bearer authentication is required")).toBe("Bearer authentication is required");
});

test("headers that carry credentials are redacted whatever their case", () => {
  expect(Redactor.from(undefined).headers({ Authorization: "Basic dXNlcjpwYXNz", "set-cookie": "sid=1", "content-type": "text/plain" })).toEqual({
    Authorization: REDACTED,
    "set-cookie": REDACTED,
    "content-type": "text/plain",
  });
});

test("free text: JSON, key=value, header lines and query strings lose the value and keep the key", () => {
  const r = Redactor.from(undefined);
  expect(r.text('{"password":"hunter2","id":1}')).toBe(`{"password":"${REDACTED}","id":1}`);
  expect(r.text("login failed password=hunter2 user=a")).toBe(`login failed password=${REDACTED} user=a`);
  expect(r.text("GET /cb?access_token=abc123&page=2 → 200")).toBe(`GET /cb?access_token=${REDACTED}&page=2 → 200`);
  expect(r.text("Cookie: sid=abc; theme=dark\nnext line")).toBe(`Cookie: ${REDACTED}\nnext line`);
  expect(r.text("SELECT * FROM users WHERE password = 'hunter2' AND id = $1")).toBe(`SELECT * FROM users WHERE password = '${REDACTED}' AND id = $1`);
  expect(r.text("{ token: 'abc', id: 1 }")).toBe(`{ token: '${REDACTED}', id: 1 }`);
  // Cut off by a snippet limit before the closing quote.
  expect(r.text('{"id":1,"access_token":"abcdefgh…')).not.toContain("abcdefgh");
  expect(r.text("UPDATE users SET password = $2 WHERE token = ?")).toBe("UPDATE users SET password = $2 WHERE token = ?");
});

test("a mismatch on a credential still says which key differed", () => {
  const r = Redactor.from(undefined);
  expect(r.text('closest route POST /login: json.password: expected "hunter2", got "hunter3"')).toBe(`closest route POST /login: json.password: expected ${REDACTED}, got ${REDACTED}`);
  expect(r.text('header authorization: expected "Bearer a1", got nothing')).toBe(`header authorization: expected ${REDACTED}, got nothing`);
});

test("a thrown assertion is redacted in message, stack, actual and expected, keeping differing values distinct", () => {
  const error = Object.assign(new Error("expected { token: 'abc', id: 1 } to equal { token: 'xyz', id: 1 }"), {
    actual: { token: "abc", id: 1 },
    expected: { token: "xyz", id: 1 },
  });
  Redactor.from(undefined).error(error);
  expect(error.message).not.toMatch(/abc|xyz/);
  expect(error.stack).not.toMatch(/abc|xyz/);
  expect(error.actual).toEqual({ token: "[redacted: actual]", id: 1 });
  expect(error.expected).toEqual({ token: "[redacted: expected]", id: 1 });
});

test("values already turned into text by the assertion library are redacted too", () => {
  const error = Object.assign(new Error("mismatch"), { actual: '{\n  "password": "hunter2",\n}', expected: "x" });
  Redactor.from(undefined).error(error);
  expect(error.actual).not.toContain("hunter2");
});

test("database changes are redacted by column, and still show which column changed", () => {
  const r = Redactor.from({ columns: ["users.email", "*.ssn"] });
  const out = r.changes({
    users: {
      inserted: [{ id: 1, email: "a@b.test", password_hash: "$2b$x", name: "Ann" }],
      updated: [{ key: { id: 2 }, before: { id: 2, email: "c@d.test" }, after: { id: 2, email: "e@f.test" }, changed: ["email"] }],
      deleted: [{ id: 3, ssn: "123" }],
    },
    orders: { inserted: [{ id: 1, email: "kept@b.test" }], updated: [], deleted: [] },
  });
  expect(out.users!.inserted).toEqual([{ id: 1, email: REDACTED, password_hash: REDACTED, name: "Ann" }]);
  expect(out.users!.updated).toEqual([{ key: { id: 2 }, before: { id: 2, email: REDACTED }, after: { id: 2, email: REDACTED }, changed: ["email"] }]);
  expect(out.users!.deleted).toEqual([{ id: 3, ssn: REDACTED }]);
  expect(out.orders!.inserted).toEqual([{ id: 1, email: "kept@b.test" }]);
});

test("bodies and URLs are redacted by structure", () => {
  const r = Redactor.from(undefined);
  expect(r.body('{"a":{"token":"t0p"}}')).toBe(`{"a":{"token":"${REDACTED}"}}`);
  expect(r.body("user=a&password=hunter2")).toBe(`user=a&password=${REDACTED}`);
  expect(r.url("/x?page=2&api_key=abc")).toBe(`/x?page=2&api_key=${REDACTED}`);
  expect(r.url("/x?page=2")).toBe("/x?page=2");
});

test("configured keys, headers and patterns add to the defaults", () => {
  const r = Redactor.from({ keys: ["card_number"], headers: ["x-internal"], patterns: ["\\d{4}-\\d{4}-\\d{4}-\\d{4}"] });
  expect(r.value({ Card_Number: 4111, password: "p", memo: "card 4111-1111-1111-1111 ok" })).toEqual({ Card_Number: REDACTED, password: REDACTED, memo: `card ${REDACTED} ok` });
  expect(r.headers({ "X-Internal": "v" })).toEqual({ "X-Internal": REDACTED });
  expect(r.text("paid with 4111-1111-1111-1111; card_number=4111")).toBe(`paid with ${REDACTED}; card_number=${REDACTED}`);
});

test("defaults: false keeps only what is listed, and redact: false keeps everything", () => {
  const only = Redactor.from({ defaults: false, keys: ["pin"] });
  expect(only.value({ pin: "1", password: "p" })).toEqual({ pin: REDACTED, password: "p" });
  expect(only.headers({ authorization: "a" })).toEqual({ authorization: "a" });
  const off = Redactor.from(false);
  expect(off.value({ password: "p" })).toEqual({ password: "p" });
  expect(off.text(`password=p ${jwt}`)).toBe(`password=p ${jwt}`);
});

test("the config takes redact and says what is wrong with it", () => {
  const app = { command: "x" };
  expect(resolveOptions({ app, redact: { keys: ["pin"] } }, "/r").redact).toEqual({ keys: ["pin"] });
  expect(resolveOptions({ app, redact: false }, "/r").redact).toBe(false);
  expect(resolveOptions({ app }, "/r").redact).toEqual({});
  expect(() => resolveOptions({ app, redact: { key: ["pin"] } as never }, "/r")).toThrow(/unknown key redact\.key; did you mean "keys"/);
  expect(() => resolveOptions({ app, redact: { patterns: ["("] } }, "/r")).toThrow(/redact\.patterns\[0\]/);
  expect(() => resolveOptions({ app, redact: { keys: "pin" } as never }, "/r")).toThrow(/redact\.keys must be a list/);
  expect(() => resolveOptions({ app, redact: { columns: ["email"] } }, "/r")).toThrow(/redact\.columns.*table\.column/);
  expect(() => resolveOptions({ app, redact: true as never }, "/r")).toThrow(/redact must be false or/);
});

test("a password inside a URL is hidden, and URLs without one are left alone", () => {
  const r = Redactor.from(undefined);
  expect(r.text("connect failed: postgresql://app:s3cr3t@127.0.0.1:5432/polls")).toBe(`connect failed: postgresql://app:${REDACTED}@127.0.0.1:5432/polls`);
  expect(r.value({ url: "redis://:hunter2@cache:6379" })).toEqual({ url: `redis://:${REDACTED}@cache:6379` });
  for (const url of ["http://127.0.0.1:5432/a@b", "mailto:ann@example.test", "git+ssh://git@example.test/repo"]) expect(r.text(url)).toBe(url);
});

// App output is unbounded: a pattern that backtracks would stall every failure report.
test("a large log is redacted in linear time", () => {
  const r = Redactor.from({ columns: ["users.ssn"], patterns: ["sk_[a-z]+"] });
  const chunks = [
    "x".repeat(200_000),
    "a.".repeat(100_000),
    "eyJabcd-".repeat(2_000),
    "http://".repeat(20_000),
    "password=".repeat(20_000),
    'GET /a?b=c&d=e → 200 {"id":1,"note":"hello world"}\n'.repeat(5_000),
  ];
  const started = performance.now();
  for (const c of chunks) r.text(c);
  expect(performance.now() - started).toBeLessThan(2_000);
});

const multipart = (boundary: string) =>
  [`--${boundary}`, 'Content-Disposition: form-data; name="password"', "", "hunter2", `--${boundary}`, 'Content-Disposition: form-data; name="user"', "", "ada", `--${boundary}--`, ""].join("\r\n");

test("a multipart body's secret fields are redacted by name, the others are left alone", () => {
  const out = Redactor.from(undefined).body(multipart("----x1"));
  expect(out).toBe(multipart("----x1").replace("hunter2", REDACTED));
  expect(Redactor.from({ keys: ["user"] }).body(multipart("----x1"))).not.toContain("ada");
  expect(Redactor.from(false).body(multipart("----x1"))).toContain("hunter2");
});

test("a multipart body keeps its secrets hidden in assertion output, not only where it is read as a body", () => {
  const r = Redactor.from(undefined);
  const body = multipart("----x1");
  const actual = { calls: [{ body }], body };
  const error = Object.assign(new Error(`expected ${JSON.stringify(body)} to contain 'nobody'`), { actual, expected: "nobody" });
  r.error(error);
  expect([error.message, error.stack, JSON.stringify(error.actual)].join()).not.toContain("hunter2");
  expect(JSON.stringify(error.actual)).toContain("ada");
  // Cut short by the runner, printed with real line breaks, and with a diff's marks before each line.
  expect(r.text(`expected '${JSON.stringify(body.slice(0, body.indexOf("hunter2") + 4)).slice(1, -1)}…' to be 1`)).not.toContain("hunt");
  expect(r.text(body.replaceAll("\r", ""))).not.toContain("hunter2");
  expect(r.text(body.split("\r\n").map((l) => `- ${l}`).join("\n"))).not.toContain("hunter2");
});

test("a field named with brackets is a secret by any of its parts", () => {
  const r = Redactor.from(undefined);
  const form = multipart("----x1").replace('name="password"', 'name="user[password]"');
  expect(r.body(form)).not.toContain("hunter2");
  expect(r.body("user%5Bpassword%5D=hunter2&user%5Bname%5D=ada")).toBe(`user%5Bpassword%5D=${REDACTED}&user%5Bname%5D=ada`);
  expect(r.value({ "password[]": "hunter2", "metadata[key]": "plan" })).toEqual({ "password[]": REDACTED, "metadata[key]": "plan" });
  expect(Redactor.from({ keys: ["ssn"] }).value({ "person[ssn]": "123" })).toEqual({ "person[ssn]": REDACTED });
  expect(redactRequest({ method: "POST", path: "/s", query: { "auth[token]": "t0ps3cret" }, body: "user%5Bpassword%5D=hunter2" }, Redactor.from(false))).toEqual({
    method: "POST",
    path: "/s",
    query: { "auth[token]": REDACTED },
    body: `user%5Bpassword%5D=${REDACTED}`,
  });
});

test("a credential name with a prefix or a suffix is one too, in every form it comes in", () => {
  const r = Redactor.from(undefined);
  const names = [
    "DB_PASSWORD", "db_password", "PGPASSWORD", "dbPasswd", "new_password2", "user_password_hash",
    "github_token", "privateToken", "X-Shopify-Access-Token", "SLACK_BOT_TOKEN", "openai_api_key", "OPENAI_APIKEY",
    "stripe_secret_key", "aws_secret_access_key", "AWSSecretAccessKey", "SECRET_KEY_BASE", "rsa_private_key", "jwt_signing_key",
    "STRIPE_WEBHOOK_SECRET", "clientSecretValue", "DB_PASSWORD_PROD",
  ];
  for (const name of names) {
    expect(r.value({ [name]: "hunter2" }), name).toEqual({ [name]: REDACTED });
    expect(r.body(JSON.stringify({ [name]: "hunter2" })), name).toBe(`{"${name}":"${REDACTED}"}`);
    expect(r.text(`${name}=hunter2`), name).toBe(`${name}=${REDACTED}`);
    expect(r.url(`/cb?${name}=hunter2`), name).toBe(`/cb?${name}=${REDACTED}`);
  }
  expect(r.headers({ "x-goog-api-key": "hunter2", "x-gitlab-token": "hunter2" })).toEqual({ "x-goog-api-key": REDACTED, "x-gitlab-token": REDACTED });
});

test("an ordinary name that only resembles a credential's is left alone", () => {
  const r = Redactor.from(undefined);
  const names = [
    "data", "value", "name", "key", "primary_key", "sort_key", "cache_key", "idempotency_key", "public_key", "key_id", "monkey",
    "token_type", "token_count", "max_tokens", "prompt_tokens", "tokenizer", "next_page_token", "nextPageToken", "page_token",
    "continuation_token", "sync_token", "password_changed_at", "password_policy", "secretary", "secret_name", "passwordless",
    "email_signature", "access_key_id",
  ];
  for (const name of names) {
    expect(r.value({ [name]: "hunter2" }), name).toEqual({ [name]: "hunter2" });
    expect(r.text(`${name}=hunter2`), name).toBe(`${name}=hunter2`);
    expect(r.url(`/cb?${name}=hunter2`), name).toBe(name === "key" ? `/cb?key=${REDACTED}` : `/cb?${name}=hunter2`);
  }
});

test("a value with spaces after `name:`, or on a `name=` line of its own, is hidden whole", () => {
  const r = Redactor.from(undefined);
  expect(r.text("password: hunter two")).toBe(`password: ${REDACTED}`);
  expect(r.text("db_password: correct horse battery\nnext line")).toBe(`db_password: ${REDACTED}\nnext line`);
  expect(r.text("DB_PASSWORD=hunter two")).toBe(`DB_PASSWORD=${REDACTED}`);
  expect(r.text("boot\n  export GITHUB_TOKEN=hunter two\ndone")).toBe(`boot\n  export GITHUB_TOKEN=${REDACTED}\ndone`);
  expect(r.text("password = hunter two")).toBe(`password = ${REDACTED}`);
  // What follows the value is kept: another pair, a delimiter, a call.
  expect(r.text("password: hunter two user: ann id=7")).toBe(`password: ${REDACTED} user: ann id=7`);
  expect(r.text("password: hunter two, user ann")).toBe(`password: ${REDACTED}, user ann`);
  expect(r.text("password: hunter two (attempt 2)")).toBe(`password: ${REDACTED} (attempt 2)`);
  expect(r.text("token = await getToken(x)")).toBe(`token = ${REDACTED} getToken(x)`);
  expect(r.text("password: null value in column")).toBe("password: null value in column");
  // In the middle of a line `name=value` ends at the space, as in logfmt and connection strings.
  expect(r.text("retry password=hunter2 in 5s")).toBe(`retry password=${REDACTED} in 5s`);
  expect(r.text("note: hello big world")).toBe("note: hello big world");
});

test("a URL password that holds an @ is hidden to its end", () => {
  const r = Redactor.from(undefined);
  expect(r.text("postgres://u:p@ss@host/db")).toBe(`postgres://u:${REDACTED}@host/db`);
  expect(r.value({ url: "redis://:a@b@c@cache:6379" })).toEqual({ url: `redis://:${REDACTED}@cache:6379` });
  expect(r.text('{"url":"amqp://u:p@ss@mq","email":"ann@example.test"}')).toBe(`{"url":"amqp://u:${REDACTED}@mq","email":"ann@example.test"}`);
  expect(r.text("redis://:a@h1:6379,redis://:b@h2")).toBe(`redis://:${REDACTED}@h1:6379,redis://:${REDACTED}@h2`);
});

test("a recorded request hides the values of prefixed names, so another key replays it", () => {
  const request = { method: "POST", path: "/s", query: { bot_token: "t1", page_token: "p2" }, json: { db_password: "t2", next_page_token: "p3" } };
  expect(redactRequest(request)).toEqual({ method: "POST", path: "/s", query: { bot_token: REDACTED, page_token: "p2" }, json: { db_password: REDACTED, next_page_token: "p3" } });
});

// Both patterns look past a word, which must not turn into backtracking over a long one.
test("long runs of words and @ signs are redacted in linear time", () => {
  const r = Redactor.from(undefined);
  const chunks = [`password: ${"a ".repeat(100_000)}`, `password: ${"a.".repeat(100_000)}(`, "password: a\n".repeat(20_000), `x://u:${"a@".repeat(100_000)}`, "x://u:@".repeat(20_000)];
  const started = performance.now();
  for (const c of chunks) r.text(c);
  expect(performance.now() - started).toBeLessThan(2_000);
});

// A name is as long as whatever the app logged before its `=`.
test("a very long name is judged in linear time", () => {
  const r = Redactor.from(undefined);
  const started = performance.now();
  for (const name of [`a${"1".repeat(200_000)}a`, `a${"_a".repeat(100_000)}`, `a${"aB".repeat(100_000)}`]) r.text(`${name}=x`);
  expect(performance.now() - started).toBeLessThan(2_000);
});

// Reading on for a value with spaces must not take later pairs out of sight.
test("a pair later on the line is still hidden, whatever stands before its name", () => {
  const r = Redactor.from(undefined);
  expect(r.text("command: java -Dspring.datasource.password=hunter2 -jar app.jar")).toBe(`command: java -Dspring.datasource.password=${REDACTED} -jar app.jar`);
  for (const before of ["mode=dev ", "mode: dev ", "password: a ", "DB_PASSWORD=a ", "run password=a "]) {
    for (const prefix of ["#", "@", "%", "$", "/", "x/", "a+", ".", "|", "-D."]) {
      for (const sep of ["=", ": ", " => ", " = "]) {
        const line = `${before}${prefix}token${sep}S3CRET`;
        expect(r.text(line), line).not.toContain("S3CRET");
      }
      for (const line of [`${before}${prefix}token="two S3CRET"`, `${before}${prefix}token: 'S3CRET'`]) expect(r.text(line), line).not.toContain("S3CRET");
    }
  }
});

test("many spaced values on one long line are redacted in linear time", () => {
  const r = Redactor.from(undefined);
  const chunks = [`mode=x ${"/a=1 ".repeat(50_000)}`, `password: a ${"/password: a ".repeat(30_000)}`, `password: a ${"#password => a ".repeat(30_000)}`];
  const started = performance.now();
  for (const c of chunks) r.text(c);
  expect(performance.now() - started).toBeLessThan(2_000);
});

// A query value runs to the next space, so hiding a longer name's took what came after it, name and all.
test("hiding more in a query or a URL never uncovers what follows it", () => {
  const r = Redactor.from(undefined);
  for (const line of [
    "GET /a?db_password=1\\npassword: hunter2",
    "GET /a?json.token==(\\nsecond:(token => hunter2",
    "Cookie: expected Bearer |args: hunter2?x_token=a,, got b",
    "GET /a?x_token=1?a[Cookie: hunter2",
    "redis://:a@h1,password=p@hunter2",
  ]) {
    expect(r.text(line), line).not.toContain("hunter2");
  }
});
