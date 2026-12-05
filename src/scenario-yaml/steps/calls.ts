import { WEBHOOK_PROVIDERS as PROVIDERS } from "../../protocols/webhook.js";
import { isGrpcStatusName, isMapping, isNameMap, mapping, nonEmptyString, type StepCheck, type StepRules } from "./check.js";

const WEBHOOK_KEYS = ["provider", "secret", "event", "stale", "invalidSignature", "url"];
const WEBHOOK_PROVIDERS: readonly string[] = PROVIDERS;
/** A request may also go to a captured URL of the app, e.g. a link from a mail: `GET {{link}}`. */
const REQUEST = /^[A-Za-z]+\s+(\/\S*|\{\{[^}]+\}\}\S*)$/;
const FILE_PART_KEYS = ["file", "content", "filename", "type"];
const STATUS = /^(\d{3}|[1-5]xx)$/;

export const request: StepRules = {
  keys: ["headers", "query", "json", "form", "multipart", "body", "graphql", "follow", "auth", "webhook", "concurrency", "expect", "capture", "within", "every", "timeout"],
  before: nonEmptyString,
  after(c) {
    const { raw, at, fail, call } = c;
    const expect = raw.expect as Record<string, unknown> | undefined;
    call("request", REQUEST);
    if (["json", "form", "multipart", "body", "graphql"].filter((k) => raw[k] !== undefined).length > 1) fail(c.node, "use only one of json / form / multipart / body / graphql");
    if (raw.multipart !== undefined) {
      const fields = mapping(c, at("multipart"), raw.multipart, "`multipart` maps field names to values, e.g. { name: ada, avatar: { file: ada.png } }");
      for (const [k, v] of Object.entries(fields)) {
        for (const part of Array.isArray(v) ? v : [v]) {
          if (part && typeof part === "object") {
            const bad = Object.keys(part).find((x) => !FILE_PART_KEYS.includes(x));
            if (bad) fail(at("multipart"), `unknown key "${bad}" in multipart field "${k}" (allowed: ${FILE_PART_KEYS.join(", ")})`);
            if (("file" in part) === ("content" in part)) fail(at("multipart"), `multipart field "${k}" needs one of \`file\` (a path relative to the scenario file) or \`content\``);
          } else if (part === null) fail(at("multipart"), `multipart field "${k}" has no value`);
        }
      }
    }
    if (raw.graphql !== undefined) {
      const g = raw.graphql as Record<string, unknown> | string | null;
      const ok = (typeof g === "string" && g.trim()) || (isMapping(g) && typeof g.query === "string" && Object.keys(g).every((k) => ["query", "variables", "operationName"].includes(k)));
      if (!ok) fail(at("graphql"), "`graphql` is the query, or { query, variables, operationName }");
    }
    if (raw.webhook !== undefined) {
      const w = mapping(c, at("webhook"), raw.webhook, "`webhook` must be a mapping such as { provider: stripe, secret: whsec_test }");
      for (const k of Object.keys(w)) if (!WEBHOOK_KEYS.includes(k)) fail(at("webhook"), `unknown key "${k}" in webhook (allowed: ${WEBHOOK_KEYS.join(", ")})`);
      if (typeof w.secret !== "string" || !w.secret) fail(at("webhook"), "`webhook.secret` is required: the signing secret the app is configured with");
      const p = w.provider;
      if (!(typeof p === "string" ? WEBHOOK_PROVIDERS.includes(p) : p && typeof p === "object" && typeof (p as { header?: unknown }).header === "string")) {
        fail(at("webhook"), `\`webhook.provider\` must be one of ${WEBHOOK_PROVIDERS.join(", ")} or { header, prefix, encoding }`);
      }
    }
    if (raw.auth !== undefined && raw.auth !== true && !isMapping(raw.auth)) fail(at("auth"), "`auth` must be true or the token's claims, e.g. { sub: u1, roles: [admin] }");
    if (raw.concurrency !== undefined && !(Number.isInteger(raw.concurrency) && (raw.concurrency as number) >= 1)) fail(at("concurrency"), "`concurrency` must be a positive whole number");
    checkTimeouts(c);
    if (raw.within !== undefined && raw.concurrency !== undefined) fail(at("within"), "`within` repeats one request until it passes; it can't be combined with `concurrency`");
    const queries = expect?.queries;
    if (queries !== undefined && !(Number.isInteger(queries) && (queries as number) >= 0)) fail(at("expect"), "`expect.queries` is the most SQL statements the request may run, e.g. 3");
    if (queries !== undefined && raw.concurrency !== undefined) fail(at("expect"), "`expect.queries` can't be used with `concurrency`");
    const status = expect?.status;
    // A template (`{{status}}` from `each`) is only known when the step runs.
    const ok = (s: unknown) => (typeof s === "number" && Number.isInteger(s)) || (typeof s === "string" && (s.includes("{{") || STATUS.test(s)));
    if (status !== undefined && !(Array.isArray(status) ? status.length > 0 && status.every(ok) : ok(status))) {
      fail(at("expect"), `\`expect.status\` is a code (201), a class (2xx) or a list of them, got ${JSON.stringify(status)}`);
    }
    if (raw.concurrency !== undefined && raw.capture !== undefined) fail(at("capture"), "`capture` can't be used with `concurrency`: there is more than one response");
    const statuses = expect?.statuses;
    if (statuses !== undefined) {
      if (raw.concurrency === undefined) fail(at("expect"), "`expect.statuses` needs `concurrency`");
      if (!statuses || typeof statuses !== "object" || Object.entries(statuses).some(([k, v]) => !/^(\d{3}|[1-5]xx)$/i.test(k) || !Number.isInteger(v))) {
        fail(at("expect"), "`expect.statuses` maps status codes or classes to counts, e.g. { 201: 1, 409: 9 } or { 2xx: 1, 4xx: 9 }");
      }
    }
  },
};

function checkTimeouts({ raw, at, fail }: StepCheck) {
  if (raw.timeout !== undefined && !(typeof raw.timeout === "number" && raw.timeout > 0)) fail(at("timeout"), "`timeout` must be a positive number of milliseconds");
  if (raw.every !== undefined && !(typeof raw.every === "number" && raw.every > 0)) fail(at("every"), "`every` must be a positive number of milliseconds");
  if (raw.every !== undefined && raw.within === undefined) fail(at("every"), "`every` sets the pause between attempts of a `within` step; add `within: <ms>`");
}

export const submit: StepRules = {
  keys: ["form", "fields", "headers", "follow", "expect", "capture"],
  before(c) {
    const { raw, at, fail } = c;
    if (raw.submit !== true && (typeof raw.submit !== "string" || !raw.submit.trim())) fail(at("submit"), "`submit:` names the button to press (its text), or is `true` for the form's only button");
    if (raw.form !== undefined && !(typeof raw.form === "string" || (Number.isInteger(raw.form) && (raw.form as number) >= 0))) fail(at("form"), "`form` is the form's id or name, or its position on the page (0 for the first)");
    if (raw.fields === undefined) return;
    const fields = mapping(c, at("fields"), raw.fields, "`fields` must map field names to values, e.g. { email: a@b.test }");
    for (const [k, v] of Object.entries(fields)) {
      const scalar = (x: unknown) => typeof x === "string" || typeof x === "number";
      const isFile = isMapping(v) && Object.keys(v).every((x) => FILE_PART_KEYS.includes(x)) && ("file" in v) !== ("content" in v);
      if (!(scalar(v) || typeof v === "boolean" || (Array.isArray(v) && v.every(scalar)) || isFile)) fail(at("fields"), `field "${k}" must be a string, number, true / false, a list, or a file ({ file: path } or { content, filename })`);
    }
  },
};

export const grpc: StepRules = {
  keys: ["message", "metadata", "timeout", "expect", "capture", "within", "every"],
  before: nonEmptyString,
  after(c) {
    const { raw, at, fail } = c;
    if (raw.metadata !== undefined && !isNameMap(raw.metadata)) fail(at("metadata"), "`metadata` maps names to strings, e.g. { authorization: Bearer t }");
    checkTimeouts(c);
    const e = raw.expect as Record<string, unknown> | undefined;
    const st = e?.status;
    if (st !== undefined && !(isGrpcStatusName(st) || (Number.isInteger(st) && (st as number) >= 0 && (st as number) <= 16))) {
      fail(at("expect"), `\`expect.status\` is a gRPC status such as OK or NOT_FOUND (or its code), got ${JSON.stringify(st)}`);
    }
    if (e?.messages !== undefined && !Array.isArray(e.messages)) fail(at("expect"), "`expect.messages` is the list of reply messages of a stream");
  },
};
