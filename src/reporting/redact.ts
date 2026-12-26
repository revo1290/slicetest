/**
 * Keeps secrets out of everything slicetest writes: failure output, CI, session and MCP reports,
 * traces, diagrams, recordings and saved scenarios. Scenarios always compare the real values.
 */
import { isDeepStrictEqual } from "node:util";
import type { Changes, Row } from "../database/db.js";

export interface RedactOptions {
  /** JSON, form, query and column names whose values are hidden, at any depth, ignoring case. */
  keys?: string[];
  /** Header names whose values are hidden. */
  headers?: string[];
  /** Database columns: `users.email`, or `*.ssn` for every table. */
  columns?: string[];
  /** Regular expressions; what they match is hidden wherever it appears, logs included. */
  patterns?: string[];
  /** `false`: hide only what is listed here, not the built-in credential names, headers and token shapes. */
  defaults?: boolean;
}

export const REDACT_KEYS = ["keys", "headers", "columns", "patterns", "defaults"] as const satisfies readonly (keyof RedactOptions)[];

export const REDACTED = "[redacted]";

/** Credentials by name: `api_key`, `key`, `access_token`, `client_secret`, `password`, `appid`, signatures. */
export const SECRET =
  /^(api[-_]?key|apikey|key|(access|refresh|id|auth|session|csrf|api)[-_]?token|token|client[-_]?secret|app[-_]?secret|secret|((old|new|current)[-_]?)?password([-_]?(confirmation|hash|digest))?|passwd|appid|private[-_]?key|signature|sig|x-amz-(signature|credential|security-token))$/i;

// Not `key`, `id` or `signature` at the end of any name: `primary_key`, `app_id` and `email_signature` are data.
const ENDING = /(?:^|_)(?:[a-z0-9]*(?:password|passwd|apikey|secretkey|privatekey|accesstoken|authtoken)|token|secret|(?:api|secret|private|access|signing|encryption|master)_key)(?:_(?:confirmation|confirm|hash|digest|base|value|prod|production|staging|dev|test))?$/;
// Cursors and a model's vocabulary, which failure output has to show: `next_page_token`, `eos_token`.
const NOT_A_CREDENTIAL = /(?:^|_)(?:page|next|prev|previous|continuation|sync|pagination|cursor|idempotency|cancellation|eos|bos|pad|stop)_token$/;

/** `SECRET`, or a longer name that ends in a credential's words: `DB_PASSWORD`, `githubToken`, `aws_secret_access_key`. */
export function secretName(name: string) {
  if (SECRET.test(name)) return true;
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[-.]/g, "_")
    // Not `/_?\d+$/`: started at every digit of a long run that doesn't end the name, it is quadratic.
    .replace(/(?<!\d)\d+$/, "")
    .replace(/_$/, "");
  return ENDING.test(words) && !NOT_A_CREDENTIAL.test(words);
}

/** `user[password]` names its field by what is in the brackets too. */
const parts = (name: string) => [name, ...name.split(/[[\]]+/).filter(Boolean)];

/** In bodies and rows, a bare `key` is usually data (a KV store's key, a record's key) that tells things apart. */
const inBody = (name: string, secret: (k: string) => boolean) => parts(name).some((k) => secret(k) && k.toLowerCase() !== "key");
export const bodySecret = (name: string) => inBody(name, secretName);

const HEADERS = ["authorization", "proxy-authorization", "cookie", "set-cookie", "x-api-key", "x-auth-token"];

/** Credentials recognisable without a name. A bearer value needs a digit, so prose ("Bearer authentication") stays. */
const SHAPES: [RegExp, string][] = [
  [/\beyJ[\w-]{4,}\.eyJ[\w-]{4,}\.[\w-]*/g, REDACTED],
  [/\b(Bearer|Basic) (?=[A-Za-z._~+/=-]*\d)[A-Za-z0-9._~+/=-]{8,}/g, `$1 ${REDACTED}`],
  // The password in a URL, e.g. a database URL an app logs when it can't connect.
  [/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^\s:/@"']*):[^\s/@"']+@/gi, `$1:${REDACTED}@`],
];
/** The rest of a password that holds an `@`. Run last: it can take a later pair's name with it. */
const URL_REST = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^\s:/@"']*):[^\s/"']+@/gi;

const FORM_BODY = /^[^\s=&]+=[^\s&]*(&[^\s=&]+=[^\s&]*)*$/;
const QUERY_PAIR = /([?&])([\w.%[\]-]+)=([^&#\s"'`]*)/g;
/** `name: value`, `"name":"value"`, `name = 'value'`, also inside a JSON string (`\"name\":\"value\"`). */
const PAIR = /(\\?["'])?(?<![\w-])([A-Za-z_][\w-]*)\1([ \t]*(?:=>|===?|[:=])[ \t]*)(?:(\\?["'`])((?:(?!\4)(?:\\.|[^\\\n]))*)(\4|(?=\n|$))|([^\s"'`,&;(){}[\]<>\\]+)(?![^\s"'`,&;(){}[\]<>\\])(?!\())/g;
/** A character of an unquoted value. */
const BARE = "[^\\s\"'`,&;(){}[\\]<>\\\\]";
/** The words after a value, up to a call or one that begins the next `name:` or `name=`. */
// Not part of `PAIR`: what it consumed was never searched again, so `mode=a -Dx.password=…` was printed.
const MORE = new RegExp(String.raw`(?:[ \t]+(?![:=])(?![A-Za-z_][\w.-]*[ \t]*[:=])${BARE}+(?!${BARE})(?!\())*`, "y");

/** Whether only indentation, `export` or a diff's mark stand before `at` on its line. */
function startsLine(s: string, at: number) {
  // A slice, not `lastIndexOf("\n")`: on one long line that is quadratic.
  const before = s.slice(Math.max(0, at - 80), at);
  return /(?:\n|\\n)(?:[-+] )?[ \t]*(?:export[ \t]+)?$/.test(at <= 80 ? `\n${before}` : before);
}
/** A line break, as it is or escaped inside a quoted string, with what a diff puts before a line. */
const NL = String.raw`(?:\r?\n(?:[-+] )?[ \t]*|\\r\\n|\\n)`;
const REST = String.raw`(?:(?!\\[rn])[^\r\n])*`;
/** A multipart part's headers and value, wherever they are quoted: in a diff, a message or a list of calls. */
const PART = new RegExp(String.raw`(Content-Disposition:(?:(?!\\[rn])[^\r\n])*?\bname=\\?"?([^"\\\r\n;]*)${REST}(?:${NL}Content-[\w-]+:${REST})*${NL}${NL})((?:(?!${NL}--|…)[\s\S])+)`, "gi");

/** The boundary of a body that is a multipart form: its first line, which closes it with `--` after it. */
function boundaryOf(body: string) {
  const boundary = /^--([^\r\n]+)\r\n/.exec(body)?.[1];
  return boundary && body.includes(`\r\n--${boundary}--`) ? boundary : undefined;
}

/** A multipart form under a fixed boundary: clients draw a new one for every request. Other bodies as they are. */
export function oneBoundary(body: string) {
  const boundary = boundaryOf(body);
  return boundary ? body.split(`--${boundary}`).join("--boundary") : body;
}

/** A multipart form with the values of the fields `secret` names hidden, its other parts through `other`; undefined for another body. */
export function redactMultipart(body: string, secret: (name: string) => boolean, other: (part: string) => string) {
  const boundary = boundaryOf(body);
  if (!boundary) return undefined;
  return body
    .split(`--${boundary}`)
    .map((part) => {
      const head = part.indexOf("\r\n\r\n");
      const name = head < 0 ? undefined : /\bname="?([^";\r\n]*)/i.exec(part.slice(0, head))?.[1];
      return name !== undefined && secret(name) ? `${part.slice(0, head)}\r\n\r\n${REDACTED}\r\n` : other(part);
    })
    .join(`--${boundary}`);
}

/** Bare words after `name:` that aren't values: literals, SQL placeholders, and the words of a mismatch. */
const NOT_A_VALUE = /^(null|undefined|true|false|nothing|expected|\$\d+|\?|:\w+|%s)$/;
/** A mismatch slicetest explains: `json.password: expected "a", got "b"`. */
const MISMATCH = /(?<![\w.-])((?:[\w-]+\.)*[\w-]+)(: expected )(.+?)(, got )(.*)$/gm;

export class Redactor {
  #keys: Set<string>;
  #headers: Set<string>;
  #columns: [table: string, column: string][];
  #patterns: RegExp[];
  #headerLine?: RegExp;
  #strict?: Redactor;

  private constructor(
    readonly enabled: boolean,
    readonly defaults: boolean,
    private readonly options: RedactOptions,
  ) {
    const lower = (list: string[] = []) => list.map((s) => s.toLowerCase());
    this.#keys = new Set(lower(options.keys));
    this.#headers = new Set([...(defaults ? HEADERS : []), ...lower(options.headers)]);
    this.#columns = lower(options.columns).map((c) => [c.slice(0, c.lastIndexOf(".")), c.slice(c.lastIndexOf(".") + 1)]);
    this.#patterns = (options.patterns ?? []).map((p) => new RegExp(p, "g"));
    if (this.#headers.size) {
      const names = [...this.#headers].map((h) => h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
      this.#headerLine = new RegExp(`(?<![\\w-])(${names})(:[ \\t]*)(?![ \\t]|["'\`[]|expected |\\\\)([^\\n]+)`, "gi");
    }
  }

  /** `undefined`: the defaults. `false`: nothing is hidden. */
  static from(options: RedactOptions | false | undefined) {
    if (options === false) return new Redactor(false, false, {});
    return new Redactor(true, options?.defaults !== false, options ?? {});
  }

  /** A JSON, form or column name whose value is a credential. */
  key(name: string) {
    return this.#listed(name) || (this.defaults && bodySecret(name));
  }

  #listed(name: string) {
    return parts(name.toLowerCase()).some((k) => this.#keys.has(k) || this.#headers.has(k));
  }

  /** A query parameter: as `key()`, and by default a bare `key` too. */
  param(name: string) {
    return this.key(name) || (this.defaults && secretName(name));
  }

  header(name: string) {
    return this.#headers.has(name.toLowerCase());
  }

  column(table: string | undefined, column: string) {
    const t = table?.toLowerCase().replace(/^public\./, "");
    const c = column.toLowerCase();
    // Without a table (a query's result), a listed column is hidden under any.
    return this.#columns.some(([wt, wc]) => wc === c && (t === undefined || wt === "*" || wt.replace(/^public\./, "") === t));
  }

  /** A single string value: patterns, token shapes and credentials in a query it holds. */
  string(s: string): string {
    return this.enabled ? this.#longer(this.#exact(s)) : s;
  }

  /** What is hidden before `text()` looks for names: only exact ones in a query, as hiding takes what follows. */
  #exact(s: string) {
    let out = s;
    for (const p of this.#patterns) out = out.replace(p, REDACTED);
    if (this.defaults) for (const [shape, to] of SHAPES) out = out.replace(shape, to);
    out = out.replace(PART, (m, head: string, name: string, v: string) => (this.key(name) && !v.startsWith("[redacted") ? `${head}${REDACTED}` : m));
    const exact = (name: string) => this.#listed(name) || (this.defaults && (SECRET.test(name) || inBody(name, (k) => SECRET.test(k))));
    return this.#query(out, exact);
  }

  /** Longer names in a query, and passwords with an `@`. Last, so that nothing is left to look for. */
  #longer(s: string) {
    const out = this.#query(s, (name) => this.param(name));
    return this.defaults ? out.replace(URL_REST, `$1:${REDACTED}@`) : out;
  }

  #query(s: string, secret: (name: string) => boolean) {
    return s.replace(QUERY_PAIR, (m, sep: string, name: string, v: string) => (v && secret(safeDecode(name)) ? `${sep}${name}=${REDACTED}` : m));
  }

  /** A URL or path: the credentials in its query, and patterns. */
  url(s: string) {
    return this.string(s);
  }

  /** Free text (logs, messages, SQL): the names are kept, the values after credential names are hidden. */
  text(s: string): string {
    if (!this.enabled) return s;
    let out = this.#exact(s);
    out = out.replace(MISMATCH, (m, at: string, mid: string, want: string, sep: string, got: string) => {
      if (!at.split(".").some((part) => this.key(part))) return m;
      const hide = (v: string) => (v === "nothing" ? v : REDACTED);
      return `${at}${mid}${hide(want)}${sep}${hide(got)}`;
    });
    if (this.#headerLine) out = out.replace(this.#headerLine, (m, name: string, sep: string, v: string) => (v.startsWith(REDACTED) ? m : `${name}${sep}${REDACTED}`));
    return this.#longer(this.#pairs(out));
  }

  /** The values after credential names. Spans, not replacements: one hidden whole may run into the next pair. */
  #pairs(s: string) {
    let out = "";
    let hidden = 0;
    for (const m of s.matchAll(PAIR)) {
      const [pair, , name, sep, open, quoted, close, bare] = m;
      if (!this.key(name!)) continue;
      let to = m.index + pair.length;
      let from: number;
      if (open !== undefined) {
        if (!quoted || quoted.startsWith("[redacted")) continue;
        to -= close!.length;
        from = to - quoted.length;
      } else {
        if (NOT_A_VALUE.test(bare!)) continue;
        from = to - bare!.length;
        // Elsewhere `name=value` ends at a space, as in logfmt and connection strings.
        // Not read on from inside a hidden span: it ends at the same word, and doing so again is quadratic.
        if (to > hidden && (/^[ \t]*:[ \t]/.test(sep!) || startsLine(s, m.index))) {
          MORE.lastIndex = to;
          to += MORE.exec(s)![0].length;
        }
      }
      if (from >= hidden) out += s.slice(hidden, from) + REDACTED;
      hidden = Math.max(hidden, to);
    }
    return out + s.slice(hidden);
  }

  /** A parsed value: everything under a credential name is hidden whole, other strings go through `string()`. */
  value<T>(value: T): T {
    return this.enabled ? (this.#walk(value, false, new Map()) as T) : value;
  }

  /** As `value()`, but only strings are replaced, so a recorded reply keeps the types its client reads. */
  recorded<T>(value: T): T {
    return this.enabled ? (this.#walk(value, true, new Map()) as T) : value;
  }

  #walk(v: unknown, stringsOnly: boolean, seen: Map<object, unknown>): unknown {
    if (typeof v === "string") return this.#embedded(v, stringsOnly);
    if (!plain(v)) return v;
    const known = seen.get(v);
    if (known) return known;
    if (Array.isArray(v)) {
      const list: unknown[] = [];
      seen.set(v, list);
      for (const x of v) list.push(this.#walk(x, stringsOnly, seen));
      return list;
    }
    const out: Record<string, unknown> = {};
    seen.set(v, out);
    for (const [k, x] of Object.entries(v)) {
      out[k] = this.key(k) && hideable(x) && (!stringsOnly || typeof x === "string") ? REDACTED : this.#walk(x, stringsOnly, seen);
    }
    return out;
  }

  /** A string that is itself JSON (a text column, an event's data) is redacted by its structure. */
  #embedded(s: string, stringsOnly: boolean) {
    if (/^\s*[[{]/.test(s)) {
      const json = parse(s);
      if (json !== undefined && typeof json === "object" && json !== null) {
        const out = this.#walk(json, stringsOnly, new Map());
        if (!isDeepStrictEqual(out, json)) return JSON.stringify(out);
        return s;
      }
    }
    return this.string(s);
  }

  /** A request or response body as text: JSON and forms (multipart too) by their names, anything else as free text. */
  body(text: string): string {
    if (!this.enabled || !text) return text;
    const json = parse(text);
    if (json !== undefined) {
      const out = this.value(json);
      return isDeepStrictEqual(out, json) ? text : JSON.stringify(out);
    }
    if (FORM_BODY.test(text)) {
      return text
        .split("&")
        .map((pair) => {
          const i = pair.indexOf("=");
          const name = pair.slice(0, i);
          const v = pair.slice(i + 1);
          return v && this.key(safeDecode(name)) ? `${name}=${REDACTED}` : `${name}=${this.string(v)}`;
        })
        .join("&");
    }
    return redactMultipart(text, (name) => this.key(name), (part) => this.text(part)) ?? this.text(text);
  }

  /** An expectation to write into a scenario: a hidden value is expected by its type, which a replay can meet. */
  expectation(value: unknown): unknown {
    if (!this.enabled) return value;
    const type = (v: unknown) => ({ $type: Array.isArray(v) ? "array" : typeof v });
    const walk = (v: unknown): unknown => {
      if (typeof v === "string") return this.string(v) === v ? v : type(v);
      if (Array.isArray(v)) return v.map(walk);
      if (!plain(v)) return v;
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, this.key(k) && hideable(x) && !isMatcher(x) ? type(x) : walk(x)]));
    };
    return walk(value);
  }

  headers<T extends string | string[] | undefined>(headers: Record<string, T>): Record<string, T> {
    if (!this.enabled) return headers;
    return Object.fromEntries(
      Object.entries(headers).map(([k, v]) => {
        const hide = this.header(k) || this.key(k);
        const each = (s: string) => (hide ? REDACTED : this.string(s));
        return [k, (v === undefined ? v : Array.isArray(v) ? v.map(each) : each(v as string)) as T];
      }),
    );
  }

  /** `table` undefined: the row of a query, whose columns could be from any table. */
  row<T extends Row>(table: string | undefined, row: T): T {
    if (!this.enabled) return row;
    const out = this.value(row) as Row;
    for (const [k, v] of Object.entries(row)) if (this.column(table, k) && v !== null && v !== undefined) out[k] = REDACTED;
    return out as T;
  }

  changes(changes: Changes): Changes {
    if (!this.enabled) return changes;
    return Object.fromEntries(
      Object.entries(changes).map(([table, c]) => [
        table,
        {
          inserted: c.inserted.map((r) => this.row(table, r)),
          updated: c.updated.map((u) => ({ key: this.row(table, u.key), before: this.row(table, u.before), after: this.row(table, u.after), changed: u.changed })),
          deleted: c.deleted.map((r) => this.row(table, r)),
        },
      ]),
    );
  }

  /**
   * A thrown assertion, in place: the runner prints its message, stack and a diff of `actual` and `expected`.
   * An assertion doesn't say which table a row came from, so a column of `columns` is hidden under any name here.
   */
  error(e: unknown) {
    if (!this.enabled) return;
    this.#strict ??= this.#columns.length ? new Redactor(true, this.defaults, { ...this.options, keys: [...(this.options.keys ?? []), ...this.#columns.map(([, c]) => c)], columns: [] }) : this;
    this.#strict.#error(e, new Set());
  }

  #error(e: unknown, seen: Set<unknown>) {
    if (!e || typeof e !== "object" || seen.has(e)) return;
    seen.add(e);
    const err = e as { message?: unknown; stack?: unknown; actual?: unknown; expected?: unknown; diff?: unknown; cause?: unknown; errors?: unknown };
    const set = (k: "message" | "stack" | "actual" | "expected" | "diff", v: unknown) => {
      try {
        err[k] = v;
      } catch {
        // A frozen or getter-only property: left as it is.
      }
    };
    // Read the stack first: V8 builds it from the message on first access.
    const stack = err.stack;
    for (const k of ["message", "diff"] as const) if (typeof err[k] === "string") set(k, this.text(err[k] as string));
    if (typeof stack === "string") set("stack", this.text(stack));
    if (err.actual !== undefined || err.expected !== undefined) {
      const [actual, expected] = this.#pair(err.actual, err.expected, new Set());
      if (err.actual !== undefined) set("actual", actual);
      if (err.expected !== undefined) set("expected", expected);
    }
    this.#error(err.cause, seen);
    if (Array.isArray(err.errors)) for (const inner of err.errors) this.#error(inner, seen);
  }

  /** Redact both sides of a comparison together, so a hidden value that differs still shows as a difference. */
  #pair(actual: unknown, expected: unknown, seen: Set<object>): [unknown, unknown] {
    if (typeof actual === "string" || typeof expected === "string") {
      const one = (v: unknown) => (typeof v === "string" ? (parse(v) !== undefined ? this.body(v) : this.text(v)) : this.value(v));
      return [one(actual), one(expected)];
    }
    if (!plain(actual) || !plain(expected) || Array.isArray(actual) !== Array.isArray(expected) || seen.has(actual)) {
      return [this.value(actual), this.value(expected)];
    }
    seen.add(actual);
    const a = (Array.isArray(actual) ? [] : {}) as Record<string, unknown>;
    const x = (Array.isArray(expected) ? [] : {}) as Record<string, unknown>;
    const from = actual as Record<string, unknown>;
    const to = expected as Record<string, unknown>;
    for (const k of new Set([...Object.keys(from), ...Object.keys(to)])) {
      let pair: [unknown, unknown];
      if (!Array.isArray(actual) && this.key(k) && (hideable(from[k]) || hideable(to[k]))) {
        const differs = !isDeepStrictEqual(from[k], to[k]);
        const hide = (v: unknown, side: string) => (hideable(v) && !matcher(v) ? (differs ? `[redacted: ${side}]` : REDACTED) : v);
        pair = [hide(from[k], "actual"), hide(to[k], "expected")];
      } else pair = this.#pair(from[k], to[k], seen);
      if (k in from) a[k] = pair[0];
      if (k in to) x[k] = pair[1];
    }
    seen.delete(actual);
    return [a, x];
  }
}

/** A YAML matcher describes a value. */
function isMatcher(v: unknown) {
  return !!v && typeof v === "object" && Object.keys(v).some((k) => k.startsWith("$"));
}

const ACTIVE = Symbol.for("slicetest.redactor");
const slot = globalThis as { [ACTIVE]?: Redactor };

/** The running config's redactor, for the places a scenario's runtime doesn't reach (matcher messages). */
export function activeRedactor() {
  return (slot[ACTIVE] ??= Redactor.from(undefined));
}

export function setActiveRedactor(redactor: Redactor) {
  slot[ACTIVE] = redactor;
}

function plain(v: unknown): v is object {
  if (!v || typeof v !== "object") return false;
  if (Array.isArray(v)) return true;
  const proto = Object.getPrototypeOf(v) as object | null;
  // Objects from another realm (the vm a test file runs in) have their own Object.prototype.
  return proto === null || Object.getPrototypeOf(proto) === null;
}

function hideable(v: unknown) {
  return v !== null && v !== undefined && v !== "" && typeof v !== "boolean" && !(typeof v === "string" && v.startsWith("[redacted"));
}

/** `expect.any(String)` and friends: they describe a value rather than hold one. */
function matcher(v: unknown) {
  return !!v && typeof v === "object" && typeof (v as { asymmetricMatch?: unknown }).asymmetricMatch === "function";
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function safeDecode(s: string) {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return s;
  }
}
