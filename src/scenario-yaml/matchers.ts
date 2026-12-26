import { expect } from "vitest";
import { isIPv4, isIPv6 } from "node:net";
import { interpolate, type Vars } from "./interpolate.js";
import { lookup } from "./parse.js";

export function expectRows(e: { rows?: unknown[]; count?: number } | undefined, rows: unknown[], vars: Vars, table?: string) {
  if (!e) return;
  if (e.count !== undefined && rows.length !== e.count) {
    const shown = rows.slice(0, 5).map((r) => `  ${JSON.stringify(r)}`).join("\n");
    throw new Error(`expected ${e.count} row(s)${table ? ` in ${table}` : ""}, found ${rows.length}${shown ? `:\n${shown}` : ""}`);
  }
  if (e.rows !== undefined) check(rows, e.rows, vars, table ? `rows of ${table}` : "rows");
}

/** Subset comparison with Vitest's diff: objects may have extra keys, arrays must have the same length. */
export function check(actual: unknown, expected: unknown, vars: Vars, what: string) {
  checkSubset(actual, interpolate(expected, vars), what);
}

/** `expected` (with matchers) contained in `actual`; keys set to `{ $absent: true }` must not be there. */
export function checkSubset(actual: unknown, expected: unknown, what: string) {
  const absent: string[] = [];
  const want = withoutAbsent(toMatchers(expected), [], absent);
  if (want && typeof want === "object" && !isAsymmetric(want)) expect(actual, what).toMatchObject(want as object);
  else expect(actual, what).toEqual(want);
  for (const p of absent) {
    const v = lookup(actual, p);
    if (v !== undefined) throw new Error(`${what}: expected no ${p}, got ${JSON.stringify(v)}`);
  }
}

/** `toMatchObject` never calls a matcher for a key that is missing, so `$absent` keys are taken out and checked apart. */
function withoutAbsent(v: unknown, at: string[], out: string[]): unknown {
  if (Array.isArray(v)) return v.map((x, i) => withoutAbsent(x, [...at, String(i)], out));
  if (!v || typeof v !== "object" || isAsymmetric(v)) return v;
  return Object.fromEntries(
    Object.entries(v).flatMap(([k, x]) => {
      if (x !== ABSENT) return [[k, withoutAbsent(x, [...at, k], out)]];
      out.push([...at, k].join("."));
      return [];
    }),
  );
}

const TYPES: Record<string, unknown> = {
  string: expect.any(String),
  number: expect.any(Number),
  boolean: expect.any(Boolean),
  array: expect.any(Array),
  object: expect.any(Object),
};

const FORMATS: Record<string, RegExp | ((v: string) => boolean)> = {
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
  date: /^\d{4}-\d{2}-\d{2}$/,
  "date-time": /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i,
  time: /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i,
  uri: /^[a-z][a-z0-9+.-]*:\/\/\S+$/i,
  integer: /^-?\d+$/,
  ipv4: (v) => isIPv4(v),
  ipv6: (v) => isIPv6(v),
  hostname: /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i,
  // Crockford's base32: no I, L, O or U.
  ulid: /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i,
  // Three base64url parts whose first is a JSON header with `alg`; the signature isn't checked.
  jwt: (v) => {
    const parts = v.split(".");
    if (parts.length !== 3 || !parts.slice(0, 2).every((p) => /^[A-Za-z0-9_-]+$/.test(p)) || !/^[A-Za-z0-9_-]*$/.test(parts[2]!)) return false;
    try {
      return typeof JSON.parse(Buffer.from(parts[0]!, "base64url").toString()).alg === "string";
    } catch {
      return false;
    }
  },
};

/** `{ $absent: true }`: the key isn't there (a value of `null` is there). */
const ABSENT = matcher("$absent", (v) => v === undefined);

const MATCHERS = ["$absent", "$type", "$regex", "$options", "$contains", "$any", "$gt", "$gte", "$lt", "$lte", "$closeTo", "$len", "$not", "$oneOf", "$format"];

/** An asymmetric matcher Vitest's `toEqual` / `toMatchObject` call, with a readable name in diffs. */
function matcher(name: string, test: (v: unknown) => boolean) {
  // Without $$typeof, Vitest's diff prints the object's functions; without inspect, its message prints `{ …(3) }`.
  return { $$typeof: Symbol.for("jest.asymmetricMatcher"), asymmetricMatch: test, toAsymmetricMatcher: () => name, toString: () => name, inspect: () => name };
}

/** A decimal as Postgres `numeric` and MySQL `DECIMAL` columns come back, to keep their precision: `"12.50"`. */
const DECIMAL = /^-?\d+(\.\d+)?$/;

/**
 * Numbers compare as numbers, also with decimal strings from `numeric` / `DECIMAL` columns; strings
 * (ISO dates, versions) compare as strings; anything else never matches.
 */
function compare(op: string, arg: unknown, holds: (c: number) => boolean) {
  if (typeof arg !== "number" && typeof arg !== "string") throw new Error(`${op} takes a number or a string, got ${JSON.stringify(arg)}`);
  return matcher(`${op} ${JSON.stringify(arg)}`, (v) => {
    if (typeof arg === "number") return (typeof v === "number" || (typeof v === "string" && DECIMAL.test(v))) && holds(Number(v) - arg);
    return typeof v === "string" && holds(v < arg ? -1 : v > arg ? 1 : 0);
  });
}

/** Rewound where it is made: `$oneOf`, `$not` and Vitest's `toEqual` call it without passing through `match.ts`. */
function stringMatching(re: RegExp) {
  const m = expect.stringMatching(re) as unknown as { sample: RegExp; asymmetricMatch(value: unknown): boolean };
  const match = m.asymmetricMatch;
  // With `g` or `y` its one RegExp resumes after the last match: every other call missed.
  m.asymmetricMatch = (value) => {
    m.sample.lastIndex = 0;
    return match.call(m, value);
  };
  return m;
}

function equalsMatcher(expected: unknown, actual: unknown) {
  return isAsymmetric(expected) ? (expected as { asymmetricMatch(v: unknown): boolean }).asymmetricMatch(actual) : subsetEquals(expected, actual);
}

/** `expected` contained in `actual`, with matchers anywhere: the rules of expected JSON. */
export function subsetEquals(expected: unknown, actual: unknown): boolean {
  if (isAsymmetric(expected)) return (expected as { asymmetricMatch(v: unknown): boolean }).asymmetricMatch(actual);
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((e, i) => subsetEquals(e, actual[i]));
  if (expected && typeof expected === "object") {
    return !!actual && typeof actual === "object" && Object.entries(expected).every(([k, v]) => (v === ABSENT ? (actual as Record<string, unknown>)[k] === undefined : k in actual && subsetEquals(v, (actual as Record<string, unknown>)[k])));
  }
  return Object.is(expected, actual) || expected === actual;
}

export function regexOf(pattern: unknown, flags: unknown) {
  try {
    return new RegExp(String(pattern), flags === undefined ? undefined : String(flags));
  } catch (e) {
    const bad = flags !== undefined && /flags/i.test((e as Error).message);
    throw new Error(bad ? `$options ${JSON.stringify(flags)} has a flag JavaScript doesn't know (use i, m, s, u, g...)` : `$regex ${JSON.stringify(pattern)} isn't a valid regular expression: ${(e as Error).message}`);
  }
}

function single(key: string, arg: unknown, options?: unknown): unknown {
  switch (key) {
    case "$type":
      if (arg === "null") return null;
      if (arg === "integer") return matcher("$type integer", (v) => Number.isInteger(v));
      if (typeof arg === "string" && arg in TYPES) return TYPES[arg];
      throw new Error(`$type must be one of ${Object.keys(TYPES).join(", ")}, integer, null`);
    case "$regex":
      return stringMatching(regexOf(arg, options));
    case "$contains":
      return matcher(`$contains ${JSON.stringify(arg)}`, (v) =>
        typeof v === "string" ? v.includes(String(arg)) : Array.isArray(v) ? v.some((item) => equalsMatcher(toMatchers(arg), item)) : false,
      );
    case "$any":
      return expect.anything();
    case "$absent":
      if (arg !== true) throw new Error(`$absent takes true, got ${JSON.stringify(arg)}`);
      return ABSENT;
    case "$gt":
      return compare(key, arg, (c) => c > 0);
    case "$gte":
      return compare(key, arg, (c) => c >= 0);
    case "$lt":
      return compare(key, arg, (c) => c < 0);
    case "$lte":
      return compare(key, arg, (c) => c <= 0);
    case "$closeTo": {
      // `$closeTo: 9.99` allows ±0.005 (two decimals, like toBeCloseTo); `$closeTo: [9.99, 0.1]` sets the tolerance.
      const [target, tolerance = 0.005] = Array.isArray(arg) ? arg : [arg];
      if (typeof target !== "number" || typeof tolerance !== "number" || !(tolerance >= 0)) throw new Error(`$closeTo takes a number or [number, tolerance], got ${JSON.stringify(arg)}`);
      return matcher(`$closeTo ${JSON.stringify(arg)}`, (v) => (typeof v === "number" || (typeof v === "string" && DECIMAL.test(v))) && Math.abs(Number(v) - target) <= tolerance + Number.EPSILON);
    }
    case "$len": {
      const want = toMatchers(arg);
      return matcher(`$len ${JSON.stringify(arg)}`, (v) => (typeof v === "string" || Array.isArray(v)) && equalsMatcher(want, v.length));
    }
    case "$not": {
      const want = toMatchers(arg);
      return matcher(`$not ${JSON.stringify(arg)}`, (v) => !equalsMatcher(want, v));
    }
    case "$oneOf": {
      if (!Array.isArray(arg)) throw new Error(`$oneOf takes a list, got ${JSON.stringify(arg)}`);
      const options = arg.map(toMatchers);
      return matcher(`$oneOf ${JSON.stringify(arg)}`, (v) => options.some((o) => equalsMatcher(o, v)));
    }
    case "$format": {
      const f = Object.hasOwn(FORMATS, String(arg)) ? FORMATS[String(arg)] : undefined;
      if (!f) throw new Error(`$format must be one of ${Object.keys(FORMATS).join(", ")}`);
      return matcher(`$format ${arg}`, (v) => typeof v === "string" && (typeof f === "function" ? f(v) : f.test(v)));
    }
    default:
      throw new Error(`unknown matcher ${key} (expected one of ${MATCHERS.join(", ")})`);
  }
}

/**
 * `{ $type: number }`, `{ $regex: "^ch_" }`, `{ $contains: "x" }`, `{ $any: true }`,
 * `{ $gte: 1, $lt: 10 }`, `{ $len: 3 }`, `{ $not: … }`, `{ $oneOf: [...] }` and
 * `{ $format: uuid }` become Vitest asymmetric matchers. Several `$` keys must all hold.
 */
export function toMatchers(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toMatchers);
  if (!value || typeof value !== "object" || isAsymmetric(value)) return value;
  const keys = Object.keys(value);
  if (keys.length > 0 && keys.every((k) => k.startsWith("$"))) {
    const given = value as Record<string, unknown>;
    // `$options` is the flags of the `$regex` next to it, not a matcher of its own.
    if ("$options" in given && !("$regex" in given)) throw new Error("$options belongs with $regex, e.g. { $regex: \"^ab\", $options: \"i\" }");
    const own = keys.filter((k) => k !== "$options");
    const parts = own.map((k) => single(k, given[k], given.$options));
    if (parts.length === 1) return parts[0];
    return matcher(keys.map((k) => `${k} ${JSON.stringify((value as Record<string, unknown>)[k])}`).join(", "), (v) => parts.every((p) => equalsMatcher(p, v)));
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toMatchers(v)]));
}

function isAsymmetric(v: unknown) {
  return !!v && typeof v === "object" && typeof (v as { asymmetricMatch?: unknown }).asymmetricMatch === "function";
}
