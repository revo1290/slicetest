import path from "node:path";
import { stringify } from "yaml";
import { schemaLine } from "../config/schema-ref.js";
import type { Changes } from "../database/db.js";
import { parseForm } from "../protocols/form.js";
import { activeRedactor, type Redactor } from "../reporting/redact.js";
import { mask } from "../reporting/trace.js";
import type { RecordedCall } from "../stubs/stub.js";

export interface Exchange {
  /** Response paths (`json.data.token`) a later session request referred to. */
  refs?: string[];
  method: string;
  path: string;
  contentType?: string;
  body: string;
  /** The body sent wasn't UTF-8, so `body` doesn't hold it. */
  lossy?: boolean;
  status: number;
  responseType?: string;
  response: string;
  /** Sent with the request and kept in the step (`session request --header`). */
  headers?: Record<string, string>;
  /** `auth:` of the step: a token from the `auth` issuer, with these claims. */
  auth?: true | Record<string, unknown>;
}

/** A step that arranged something (`session stub`, `session make`), kept in its place among the requests. */
export interface Arranged {
  step: Record<string, unknown>;
  /** What the step produced, by capture path (`row.id`): offered as captures when a later request uses the value. */
  values?: Record<string, unknown>;
}

export type Entry = Exchange | Arranged;
const arranged = (e: Entry): e is Arranged => "step" in e;

/** Requests a browser makes on its own, not part of what the scenario is about. */
const ASSET = /\.(ico|png|jpe?g|gif|webp|avif|svg|css|js|mjs|map|woff2?|ttf|eot)(\?|$)/i;

export interface Summary {
  requests: number;
  skippedAssets: number;
  stubs: number;
  tables: string[];
  unanswered: string[];
  /** Detected secrets replaced with environment references, described by location and variable name. */
  secrets?: string[];
}

/** `json.data.token` in a response body, or undefined. */
export function lookupJson(response: string, where: string) {
  let v: unknown = parse(response, "application/json");
  if (typeof v === "string") return undefined;
  for (const part of where.split(".").slice(1)) v = v && typeof v === "object" && Object.hasOwn(v, part) ? (v as Record<string, unknown>)[part] : undefined;
  return v;
}

/** The recorded session as a YAML scenario, with a comment header of what to review. */
/** `file`: where the scenario is written, which the `$schema` line is relative to. */
export function buildScenario(entries: Entry[], calls: Record<string, RecordedCall[]>, changes: Changes, { name = "recorded session", now = new Date(), tool = "record" as "record" | "session", file = path.resolve("recorded.scenario.yaml"), redactor = activeRedactor() } = {}) {
  const exchanges = entries.filter((e): e is Exchange => !arranged(e));
  const kept = entries.filter((e) => arranged(e) || !ASSET.test(e.path));
  const steps: Record<string, unknown>[] = [];
  const notes: string[] = [];

  // Stubs first: the answers the services gave, so the replay doesn't need them. A call a route of the
  // session answered is already a `stub` step of its own.
  const unanswered: string[] = [];
  let stubRoutes = 0;
  for (const [stub, list] of Object.entries(calls)) {
    const groups = new Map<string, RecordedCall[]>();
    for (const c of list) {
      if (!answered(c)) {
        unanswered.push(redactor.text(`${stub}: ${c.grpc ? `gRPC ${c.grpc.method}` : `${c.method} ${c.path}`}`));
        continue;
      }
      if (c.matched && !c.fallback) continue;
      const key = c.grpc ? `gRPC ${c.grpc.method}` : `${c.method} ${c.path}`;
      groups.set(key, [...(groups.get(key) ?? []), c]);
    }
    for (const [on, group] of groups) {
      if (group[0]!.grpc) {
        const answers = group.map((c) => redactor.recorded(grpcAnswer(c.grpc!)));
        const same = answers.every((a) => JSON.stringify(a) === JSON.stringify(answers[0]));
        const only = answers[0]!;
        steps.push({ stub, grpc: group[0]!.grpc.method, ...(!same ? { sequence: answers } : "fail" in only && !("stream" in only) ? { fail: only.fail } : { reply: only }) });
        stubRoutes++;
        continue;
      }
      const reply = (body: unknown) => (typeof body === "string" ? redactor.body(body) : redactor.recorded(body));
      const replies = group.map((c) => ({ status: c.response!.status, ...(c.response!.body ? { body: reply(parse(c.response!.body, c.response!.headers["content-type"])) } : {}) }));
      const same = replies.every((r) => JSON.stringify(r) === JSON.stringify(replies[0]));
      steps.push({ stub, on, ...(same ? { reply: replies[0] } : { sequence: replies }) });
      stubRoutes++;
    }
  }
  if (unanswered.length) notes.push(`These calls got no answer while ${tool === "record" ? "recording" : "the session ran"} (register a route, or give the stub an upstream / autoReply): ${unanswered.join(", ")}`);

  // Values from earlier responses (and made rows) that later requests use (ids in paths, tokens in bodies) become captures.
  const captured = new Map<string, string>();
  const offerCaptures = (i: number, values: [path: string, key: string, value: unknown][]) => {
    const later = kept.slice(i + 1).map((y) => (arranged(y) ? JSON.stringify(y.step) : `${y.path}\n${y.body}\n${Object.values(y.headers ?? {}).join("\n")}`)).join("\n");
    const capture: Record<string, string> = {};
    for (const [from, key, value] of values) {
      if ((typeof value !== "string" && typeof value !== "number") || String(value).length < 3 || !later.includes(String(value))) continue;
      if (captured.has(String(value))) continue;
      let variable = key.replace(/\W/g, "_");
      while ([...captured.values()].includes(variable)) variable += "_";
      capture[variable] = from;
      captured.set(String(value), variable);
    }
    return Object.keys(capture).length ? capture : undefined;
  };
  const substitute = (text: string) => {
    for (const [value, variable] of captured) text = text.split(value).join(`{{${variable}}}`);
    return text;
  };
  kept.forEach((x, i) => {
    if (arranged(x)) {
      const step = JSON.parse(substitute(JSON.stringify(x.step))) as Record<string, unknown>;
      const capture = offerCaptures(i, Object.entries(x.values ?? {}).map(([from, value]) => [from, from.split(".").pop()!, value]));
      steps.push(capture ? { ...step, capture } : step);
      return;
    }
    const reqPath = substitute(x.path);
    const reqBody = substitute(x.body);
    const step: Record<string, unknown> = { request: `${x.method} ${reqPath}` };
    if (x.headers && Object.keys(x.headers).length) step.headers = Object.fromEntries(Object.entries(x.headers).map(([k, v]) => [k, substitute(String(v))]));
    if (x.auth) step.auth = x.auth;
    if (x.body) {
      if (/json/i.test(x.contentType ?? "")) step.json = parse(reqBody, "application/json");
      // Nested and repeated fields survive: `form:` is encoded back the same way on replay.
      else if (/x-www-form-urlencoded/i.test(x.contentType ?? "")) step.form = parseForm(reqBody);
      else {
        step.body = reqBody;
        // A string body is otherwise sent as text/plain.
        if (x.contentType && !Object.keys(x.headers ?? {}).some((h) => h.toLowerCase() === "content-type")) step.headers = { ...(step.headers as object), "content-type": x.contentType };
        if (x.lossy) notes.push(`The body of ${redactor.text(`${x.method} ${x.path}`)} wasn't text (a binary file?), so \`body:\` doesn't hold what was sent: replace it before replaying.`);
      }
    }
    const expectation: Record<string, unknown> = { status: x.status };
    const json = /json/i.test(x.responseType ?? "") ? parse(x.response, "application/json") : undefined;
    if (json !== undefined && typeof json === "object") expectation.json = redactor.expectation(loosen(json));
    else if (!/html/i.test(x.responseType ?? "") && x.response && x.response.length <= 200 && redactor.body(x.response) === x.response) expectation.text = x.response;
    step.expect = expectation;

    // Capture top-level values that show up again later.
    if (json && typeof json === "object") {
      const top: [string, string, unknown][] = Array.isArray(json) ? [] : Object.entries(json as Record<string, unknown>).map(([key, value]) => [`json.${key}`, key, value]);
      // What a later request referred to ({{last.json.…}}), however deep it is.
      const referred: [string, string, unknown][] = (x.refs ?? []).map((from) => [from, from.split(".").filter((p) => !/^\d+$/.test(p)).pop()!, lookupJson(x.response, from)]);
      const capture = offerCaptures(i, [...top, ...referred]);
      if (capture) step.capture = capture;
    }
    steps.push(step);
  });

  for (const [stub, list] of Object.entries(calls)) {
    const byCall = new Map<string, number>();
    for (const c of list) if (answered(c)) byCall.set(c.grpc ? `gRPC ${c.grpc.method}` : `${c.method} ${c.path}`, (byCall.get(c.grpc ? `gRPC ${c.grpc.method}` : `${c.method} ${c.path}`) ?? 0) + 1);
    for (const [call, times] of byCall) steps.push(call.startsWith("gRPC ") ? { received: stub, grpc: call.slice(5), times } : { received: stub, call, times });
  }

  const tables = Object.keys(changes);
  const counts = Object.fromEntries(
    Object.entries(changes).map(([table, c]) => [
      table,
      Object.fromEntries(Object.entries({ inserted: c.inserted.length, updated: c.updated.length, deleted: c.deleted.length }).filter(([, n]) => n > 0)),
    ]),
  );
  steps.push({ changes: counts });

  const requests = kept.filter((e) => !arranged(e)).length;
  const skipped = exchanges.length - requests;
  if (skipped) notes.push(`${skipped} request(s) for static files (scripts, styles, images) were left out.`);
  if (requests === 0) notes.push(tool === "record" ? "No requests to the app were recorded; send them to the proxy URL printed when recording started." : "No requests were sent since the session started or was last reset.");
  const { steps: replay, secrets } = externalizeSecrets(steps, redactor);
  if (secrets.length) notes.push(`Set these environment variables before running. envJson variables take JSON: ${secrets.join("; ")}`);
  const header = [
    tool === "record"
      ? `# Recorded with \`npx slicetest record\` on ${now.toISOString().slice(0, 10)}. Review it before committing:`
      : `# Saved with \`npx slicetest session save\` on ${now.toISOString().slice(0, 10)}. Review it before committing:`,
    "# - give the scenario a name that says what it checks, and split it if it checks several things;",
    "# - the expectations are what the app answered, not what it should answer: check each one;",
    "# - dates and UUIDs in responses are matched by type only, and `changes` only counts rows;",
    "#   tighten what matters (see https://github.com/revo1290/slicetest/blob/main/docs/yaml-scenarios.md).",
    ...notes.map((n) => `# - ${n}`),
    schemaLine("scenario", file),
    "",
  ].join("\n");
  const yaml = header + stringify({ scenarios: [{ name: redactor.text(name), steps: replay }] }, { lineWidth: 0 });
  const summary: Summary = { requests, skippedAssets: skipped, stubs: stubRoutes, tables, unanswered, ...(secrets.length ? { secrets } : {}) };
  return { yaml, summary };
}

function externalizeSecrets(steps: Record<string, unknown>[], redactor: Redactor) {
  const secrets: string[] = [];
  if (!redactor.enabled) return { steps, secrets };
  const reference = (value: unknown, index: number, location: string) => {
    const variable = `SLICETEST_REPLAY_SECRET_${secrets.length + 1}`;
    secrets.push(`step ${index + 1}: ${location} → ${variable}`);
    return `{{${typeof value === "string" ? "env" : "envJson"}.${variable}}}`;
  };
  const isReference = (value: unknown) => typeof value === "string" && /^(?:(?:Bearer|Basic) )?\{\{[^{}]+\}\}$/i.test(value);
  return {
    secrets,
    steps: steps.map((step, index) => {
      const visit = (value: unknown, location: string, key = ""): unknown => {
        if (isReference(value) || value == null || value === "" || value === "[redacted]") return value;
        const column = typeof step.make === "string" && location.startsWith("rows.") && redactor.column(step.make, key);
        if (column || redactor.key(key)) return reference(value, index, location);
        if (typeof value === "string") {
          if ((key === "request" || key === "on" || key === "call") && location === key) {
            const space = value.indexOf(" ");
            const route = value.slice(space + 1);
            const literal = route.replace(/\{\{[^{}]+\}\}/g, "");
            if (space !== -1 && redactor.url(literal) !== literal) return value.slice(0, space + 1) + reference(route, index, location);
            return value;
          }
          return redactor.body(value) === value ? value : reference(value, index, location);
        }
        if (Array.isArray(value)) return value.map((item, i) => visit(item, `${location}.${i}`));
        if (typeof value === "object") {
          return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, visit(v, `${location}.${k}`, k)]));
        }
        return value;
      };
      return Object.fromEntries(Object.entries(step).map(([key, value]) => [key, key === "expect" || key === "capture" || key === "changes" ? value : visit(value, key, key)]));
    }),
  };
}

/** A gRPC stub answers every call with HTTP 200: one no route matched is the UNIMPLEMENTED it sent instead. */
function answered(c: RecordedCall) {
  if (c.grpc) return c.matched && c.grpc.status !== undefined;
  return !!c.response && c.response.status !== 501;
}

/** A recorded gRPC answer as a YAML one: `message` or `stream`, and `fail` for an error status. */
function grpcAnswer(g: NonNullable<RecordedCall["grpc"]>) {
  const replies = g.replies ?? [];
  const body = g.serverStreaming || replies.length > 1 ? { stream: replies } : replies.length ? { message: replies[0] } : {};
  const fail = g.status && g.status !== "OK" ? { fail: g.statusMessage ? { status: g.status, message: g.statusMessage } : g.status } : {};
  return { ...body, ...fail } as { message?: unknown; stream?: unknown[]; fail?: unknown };
}

function parse(text: string, contentType: string | undefined): unknown {
  if (/json/i.test(contentType ?? "")) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

/** Dates and UUIDs change from run to run: expect their type instead of their value. */
export function loosen(value: unknown): unknown {
  const walk = (v: unknown): unknown => {
    if (v === "[date]" || v === "[uuid]") return { $type: "string" };
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(mask(value));
}
