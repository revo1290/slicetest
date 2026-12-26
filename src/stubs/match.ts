import { isDeepStrictEqual } from "node:util";
import type { RecordedCall } from "./stub.js";

/**
 * Extra conditions a call must meet for a route to answer it. Plain values are
 * compared exactly (`json` as a subset); RegExps test strings; functions and
 * `expect.*` asymmetric matchers receive the actual value.
 */
export interface MatchOptions {
  /** A list matches a repeated parameter's values in order: `{ ids: ["1", "2"] }` for `?ids=1&ids=2`. */
  query?: Record<string, Matcher | Matcher[]>;
  headers?: Record<string, Matcher>;
  json?: unknown;
  /** Subset of a form-encoded body's fields (`call.form`). Numbers and booleans compare as the strings sent. */
  form?: Record<string, unknown>;
  body?: Matcher;
  /** A GraphQL request for this operation (its name, or a RegExp), with `variables` as a subset. */
  graphql?: { operation?: string | RegExp; variables?: unknown };
}

export type Matcher = string | number | boolean | RegExp | ((value: any) => boolean) | { asymmetricMatch(value: unknown): boolean };

/** `/search?q=tea` is the path `/search` with the query condition `q: "tea"`; `match.query` wins over the path's. */
export function splitQuery(path: string | RegExp, match: MatchOptions) {
  if (typeof path !== "string" || !path.includes("?")) return { path, match };
  const [bare, search] = [path.slice(0, path.indexOf("?")), path.slice(path.indexOf("?") + 1)];
  const params = new URLSearchParams(search);
  const query: Record<string, Matcher | Matcher[]> = Object.fromEntries([...new Set(params.keys())].map((k) => [k, params.getAll(k).length > 1 ? params.getAll(k) : params.get(k)!]));
  return { path: bare || "/", match: { ...match, query: { ...query, ...match.query } } };
}

export function compilePath(path: string | RegExp) {
  if (typeof path !== "string" || !/\/[:*]/.test(path)) return { pattern: undefined, paramNames: [] };
  const paramNames: string[] = [];
  const source = path
    .split("/")
    .map((seg) => {
      // Like Express's `*`: the rest of the path, slashes included.
      if (seg === "*") {
        paramNames.push("*");
        return "(.+)";
      }
      if (!seg.startsWith(":")) return encodeLiteral(seg).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      paramNames.push(seg.slice(1));
      return "([^/]+)";
    })
    .join("/");
  return { pattern: new RegExp(`^${source}$`), paramNames };
}

/** Returns captured params on a match, undefined otherwise. */
export function matchPath(path: string | RegExp, pattern: RegExp | undefined, actual: string, names: string[] = []) {
  if (typeof path === "string" && !pattern) return path === actual || encodeLiteral(path) === actual ? {} : undefined;
  const re = pattern ?? (path as RegExp);
  re.lastIndex = 0;
  const m = re.exec(actual);
  if (!m) return undefined;
  const params: Record<string, string> = { ...m.groups };
  names.forEach((n, i) => (params[n] = decodeSegment(m[i + 1]!)));
  return params;
}

/** A route written with a space or non-ASCII characters (`/検索`) is what the app sent percent-encoded (`/%E6%A4%9C…`). */
function encodeLiteral(path: string) {
  return path.replace(/[^\x21-\x7e]+/gu, encodeURIComponent);
}

/** A path segment decoded, or as sent when it isn't valid percent-encoding (`%zz`), instead of dropping the call. */
function decodeSegment(segment: string) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function matchConditions(match: MatchOptions, call: RecordedCall) {
  for (const [k, m] of Object.entries(match.query ?? {})) {
    if (!testQuery(m, call.query, k)) return false;
  }
  for (const [k, m] of Object.entries(match.headers ?? {})) {
    const v = call.headers[k.toLowerCase()];
    if (!test(m, Array.isArray(v) ? v.join(", ") : v)) return false;
  }
  if (match.body !== undefined && !test(match.body, call.body)) return false;
  if (match.json !== undefined && !subset(match.json, call.json)) return false;
  if (match.form !== undefined && !subset(formExpectation(match.form, call.form), call.form)) return false;
  if (match.graphql) {
    const g = call.graphql;
    if (!g) return false;
    const { operation, variables } = match.graphql;
    if (operation !== undefined && !testOperation(operation, g.operation)) return false;
    if (variables !== undefined && !subset(variables, g.variables)) return false;
  }
  return true;
}

/** The first condition of `match` that `call` fails, described; undefined when it meets them all. */
export function conditionMismatch(match: MatchOptions, call: RecordedCall): string | undefined {
  for (const [k, m] of Object.entries(match.query ?? {})) {
    if (testQuery(m, call.query, k)) continue;
    const all = call.query.getAll(k);
    const got = all.length === 0 ? "nothing" : Array.isArray(m) || all.length > 1 ? JSON.stringify(all) : JSON.stringify(all[0]);
    return `query ${k}: expected ${Array.isArray(m) ? `[${m.map(show).join(", ")}]` : show(m)}, got ${got}`;
  }
  for (const [k, m] of Object.entries(match.headers ?? {})) {
    const raw = call.headers[k.toLowerCase()];
    const v = Array.isArray(raw) ? raw.join(", ") : raw;
    if (!test(m, v)) return `header ${k.toLowerCase()}: expected ${show(m)}, got ${v === undefined ? "nothing" : JSON.stringify(v)}`;
  }
  if (match.body !== undefined && !test(match.body, call.body)) return `body: expected ${show(match.body)}, got ${JSON.stringify(call.body.slice(0, 100))}`;
  if (match.json !== undefined) {
    if (call.json === undefined) return `json: expected a JSON body, got ${call.body ? JSON.stringify(call.body.slice(0, 100)) : "an empty body"}`;
    const diff = difference(match.json, call.json, "json");
    if (diff) return diff;
  }
  if (match.form !== undefined) {
    if (call.form === undefined) return `form: expected a form-encoded body, got ${call.body ? `${call.headers["content-type"] ?? "no content type"}: ${JSON.stringify(call.body.slice(0, 100))}` : "an empty body"}`;
    const diff = difference(formExpectation(match.form, call.form), call.form, "form");
    if (diff) return diff;
  }
  if (match.graphql) {
    const g = call.graphql;
    if (!g) return "graphql: the call isn't a GraphQL request";
    const { operation, variables } = match.graphql;
    if (operation !== undefined && !testOperation(operation, g.operation)) {
      return `graphql operation: expected ${show(operation)}, got ${g.operation ?? "an anonymous operation"}`;
    }
    if (variables !== undefined) {
      const diff = difference(variables, g.variables, "variables");
      if (diff) return diff;
    }
  }
  return undefined;
}

/** Where `actual` first stops containing `expected` (the rules of `subset`), as `json.items.0.sku: expected "a", got "b"`. */
function difference(expected: unknown, actual: unknown, at: string): string | undefined {
  if (subset(expected, actual)) return undefined;
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) return `${at}: expected ${expected.length} item(s), got ${actual.length}`;
    for (const [i, e] of expected.entries()) {
      const d = difference(e, actual[i], `${at}.${i}`);
      if (d) return d;
    }
  }
  if (expected && typeof expected === "object" && !Array.isArray(expected) && !isAsymmetric(expected) && !(expected instanceof RegExp) && actual && typeof actual === "object" && !Array.isArray(actual)) {
    for (const [k, v] of Object.entries(expected)) {
      if (!(k in actual)) return `${at}.${k}: expected ${show(v)}, got nothing`;
      const d = difference(v, (actual as Record<string, unknown>)[k], `${at}.${k}`);
      if (d) return d;
    }
  }
  return `${at}: expected ${show(expected)}, got ${short(actual)}`;
}

function show(m: unknown): string {
  if (isAsymmetric(m)) return (m as { toAsymmetricMatcher?: () => string }).toAsymmetricMatcher?.() ?? String(m);
  if (m instanceof RegExp) return String(m);
  if (typeof m === "function") return "a value the given function accepts";
  return short(m);
}

function short(v: unknown) {
  const s = v === undefined ? "nothing" : JSON.stringify(v);
  return s.length > 80 ? `${s.slice(0, 79)}…` : s;
}

/** What is off about the path: a trailing slash, letter case, a prefix, or just a different path. */
export function pathHint(expected: string | RegExp, actual: string) {
  if (typeof expected !== "string") return `path ${actual} doesn't match ${expected}`;
  // Not /\/+$/: it takes quadratic time on a long run of slashes.
  const trim = (p: string) => {
    let end = p.length;
    while (p.length > 1 && end > 0 && p[end - 1] === "/") end--;
    return p.slice(0, end);
  };
  if (trim(expected) === trim(actual)) return `path is ${actual}, the route is ${expected} (trailing slash)`;
  if (expected.toLowerCase() === actual.toLowerCase()) return `path is ${actual}, the route is ${expected} (letter case)`;
  if (actual.endsWith(expected)) return `path is ${actual}, the route is ${expected}: is the base URL's path (${actual.slice(0, -expected.length)}) in the env value?`;
  if (expected.endsWith(actual)) return `path is ${actual}, the route is ${expected}: the base URL the app was given may lack ${expected.slice(0, -actual.length)}`;
  return `path is ${actual}, the route is ${expected}`;
}

/** A query condition: one matcher for the first value, or a list for every value of a repeated parameter, in order. */
function testQuery(m: Matcher | Matcher[], query: URLSearchParams, key: string) {
  if (!Array.isArray(m)) return test(m, query.get(key) ?? undefined);
  const values = query.getAll(key);
  return values.length === m.length && m.every((x, i) => test(x, values[i]));
}

function testOperation(expected: string | RegExp, name: string | undefined) {
  return expected instanceof RegExp ? name !== undefined && testRegExp(expected, name) : name === expected;
}

/** With `g` or `y`, `test()` resumes after its last match: the same call matched only every other time. */
function testRegExp(re: RegExp, value: string) {
  re.lastIndex = 0;
  return re.test(value);
}

/** `expect.stringMatching()` keeps one RegExp for every call, so that one is rewound too. */
function testMatcher(m: { asymmetricMatch(value: unknown): boolean }, value: unknown) {
  const { sample } = m as { sample?: unknown };
  if (sample instanceof RegExp) sample.lastIndex = 0;
  return m.asymmetricMatch(value);
}

export function test(m: Matcher, value: string | undefined): boolean {
  if (isAsymmetric(m)) return testMatcher(m, value);
  if (typeof m === "function") return m(value);
  if (value === undefined) return false;
  if (typeof m === "number" || typeof m === "boolean") return String(m) === value;
  return m instanceof RegExp ? testRegExp(m, value) : m === value;
}

/** `expected` is contained in `actual`: objects compare key by key, arrays element-wise. */
export function subset(expected: unknown, actual: unknown): boolean {
  if (isAsymmetric(expected)) return testMatcher(expected, actual);
  if (expected instanceof RegExp) return typeof actual === "string" && testRegExp(expected, actual);
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length && expected.every((e, i) => subset(e, actual[i]));
  }
  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object") return false;
    return Object.entries(expected).every(([k, v]) => subset(v, (actual as Record<string, unknown>)[k]));
  }
  return isDeepStrictEqual(expected, actual);
}

export function isAsymmetric(m: unknown): m is { asymmetricMatch(value: unknown): boolean } {
  return !!m && typeof m === "object" && typeof (m as { asymmetricMatch?: unknown }).asymmetricMatch === "function";
}

/**
 * Form values arrive as strings: compare `amount: 2000` and `capture: true` with what was sent.
 * Only where a string was sent, so an uploaded file's `size` stays a number.
 */
function formExpectation(expected: unknown, actual: unknown): unknown {
  if ((typeof expected === "number" || typeof expected === "boolean") && typeof actual === "string") return String(expected);
  if (Array.isArray(expected)) return expected.map((e, i) => formExpectation(e, Array.isArray(actual) ? actual[i] : undefined));
  if (expected && typeof expected === "object" && !isAsymmetric(expected) && !(expected instanceof RegExp)) {
    const at = (k: string) => (actual && typeof actual === "object" ? (actual as Record<string, unknown>)[k] : undefined);
    return Object.fromEntries(Object.entries(expected).map(([k, v]) => [k, formExpectation(v, at(k))]));
  }
  return expected;
}
