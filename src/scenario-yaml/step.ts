// The order is the one the parser's errors name the kinds in; their tests pin it.
export const STEP_KINDS = ["stub", "request", "submit", "insert", "sql", "db", "received", "grpc", "changes", "log", "checkpoint", "set", "order", "snapshot", "mail", "make", "chaos", "use"] as const;
export type StepKind = (typeof STEP_KINDS)[number];

// `grpc:` is a step of its own (a call to the app), or the method of a stub / received step.
export function kindsOf(raw: object): StepKind[] {
  return STEP_KINDS.filter((k) => k in raw && !(k === "grpc" && ("stub" in raw || "received" in raw)));
}

export type Step = (StubStep | RequestStep | GrpcStep | SubmitStep | InsertStep | MakeStep | ChaosStep | SqlStep | DbStep | ReceivedStep | ChangesStep | CheckpointStep | SetStep | OrderStep | LogStep | SnapshotStep | MailStep | UseStep) & {
  line: number;
  name?: string;
};

export type GraphQLReply = { data?: unknown; errors?: (string | { message: string })[] };
export type GrpcReply = { message?: unknown; stream?: unknown[]; metadata?: Record<string, string>; trailers?: Record<string, string>; interval?: number; fail?: StubStep["fail"] };

/** Call one of the app's gRPC methods (needs `grpc` in the config). */
export interface GrpcStep {
  grpc: string;
  /** The request message as JSON (a list of messages for a client-streaming method). */
  message?: unknown;
  metadata?: Record<string, string>;
  /** Deadline in milliseconds. Default 10000. */
  timeout?: number;
  /** `status` (default OK), `statusMessage`, `message` (a subset of the reply), `messages` (of a stream), `metadata`, `trailers`, `duration`. */
  expect?: { status?: string | number; statusMessage?: unknown; message?: unknown; messages?: unknown[]; metadata?: Record<string, unknown>; trailers?: Record<string, unknown>; duration?: number | Record<string, unknown> };
  capture?: Record<string, string>;
  within?: number;
  every?: number;
}

/** Run the steps of a `define:` entry. Values in `with` become variables inside it; what it captures is visible afterwards. */
export interface UseStep {
  use: string;
  with?: Record<string, unknown>;
}

export interface StubStep {
  stub: string;
  /** METHOD /path; or `graphql` / `grpc` instead. */
  on?: string;
  /** A GraphQL operation name, answered at any path. */
  graphql?: string;
  /** A gRPC method (`package.Service/Method`) of a gRPC stub. */
  grpc?: string;
  /** With `grpc`: answer with an error status, `UNAVAILABLE` or `{ status, message }`. */
  fail?: string | number | { status: string | number; message?: string; metadata?: Record<string, string>; trailers?: Record<string, string> };
  when?: Conditions;
  /** `sse`: a streamed reply, a list of { event, data, id } (instead of `body`). */
  /** `file`: the body from a file relative to the scenario (.json / .yaml as JSON, with `{{call.*}}`; others as they are). */
  /** With `grpc`: `message` (or `stream`, a list of messages), `metadata`, `trailers`, `interval`, and `fail` to end a stream with an error. */
  reply?: { status?: number; headers?: Record<string, string>; body?: unknown; file?: string; sse?: { event?: string; data: unknown; id?: string }[] } & GraphQLReply & GrpcReply;
  sequence?: ({ status?: number; headers?: Record<string, string>; body?: unknown; file?: string; sse?: { event?: string; data: unknown; id?: string }[] } & GraphQLReply & GrpcReply)[];
  networkError?: boolean;
  times?: number;
  delay?: number;
  /** The app may not call this route; `strictStubs` doesn't report it. */
  optional?: boolean;
}

export interface Conditions {
  query?: Record<string, unknown>;
  headers?: Record<string, unknown>;
  json?: unknown;
  /** Subset of a form-encoded body's fields, bracket keys nested (`metadata[order]` → `metadata: { order }`). */
  form?: Record<string, unknown>;
  body?: unknown;
  /** Subset of a GraphQL request's variables (with `graphql`). */
  variables?: unknown;
  /** gRPC metadata (with `grpc`). */
  metadata?: Record<string, unknown>;
}

export interface RequestStep {
  request: string;
  headers?: Record<string, string>;
  query?: Record<string, unknown>;
  json?: unknown;
  form?: Record<string, unknown>;
  /** A `multipart/form-data` body: values are fields, `{ file, type, filename }` uploads a file relative to the scenario, `{ content, filename, type }` an inline one. */
  multipart?: Record<string, unknown>;
  body?: string;
  /** A GraphQL operation sent as the JSON body. */
  graphql?: string | { query: string; variables?: Record<string, unknown>; operationName?: string };
  follow?: boolean;
  /** Send `Authorization: Bearer` with a token from the `auth` issuer: `true`, or the claims, e.g. { sub: u1, roles: [admin] }. */
  auth?: true | Record<string, unknown>;
  /** Sign the body as this provider would deliver a webhook: { provider: stripe, secret: whsec_test, event, stale, invalidSignature }. */
  webhook?: { provider: string | { header: string; algorithm?: string; encoding?: "hex" | "base64"; prefix?: string }; secret: string; event?: string; stale?: boolean; invalidSignature?: boolean };
  /** Send the request this many times at once. `expect` applies to every response; `statuses` counts them. */
  concurrency?: number;
  /** Repeat the request until `expect` passes, for up to this many ms: polling a job the app finishes later. */
  within?: number;
  /** With `within`: ms between attempts. Default 200. */
  every?: number;
  /** Fail when the app hasn't answered within this many ms (overrides `http.timeout`). */
  timeout?: number;
  /** `queries`: at most this many SQL statements (not counting BEGIN/COMMIT), with `db.queries` on. */
  /** `schema`: a JSON Schema for the response JSON, inline or `file#/pointer` relative to the scenario file. */
  expect?: { events?: Record<string, unknown>[]; cookies?: Record<string, Record<string, unknown> | null>; duration?: number | Record<string, unknown>; status?: number | string | (number | string)[]; statuses?: Record<string, number>; headers?: Record<string, unknown>; json?: unknown; text?: unknown; html?: unknown; queries?: number; schema?: string | object };
  capture?: Record<string, string>;
}

/**
 * Submit a form of the page the last request returned, as a browser with JavaScript off would.
 * `submit:` names the button to press (its text, value, name or id), or is `true` for the form's only button.
 */
export interface SubmitStep {
  submit: string | true;
  /** The form by id, name or 0-based position, when the page has several. */
  form?: string | number;
  /** Values typed into the form by field name; true / false / a list check checkboxes and radios. */
  /** `{ file: path }` (relative to the scenario) or `{ content, filename, type }` for a file input. */
  fields?: Record<string, string | number | boolean | (string | number)[] | FilePart>;
  headers?: Record<string, string>;
  follow?: boolean;
  expect?: { events?: Record<string, unknown>[]; cookies?: Record<string, Record<string, unknown> | null>; duration?: number | Record<string, unknown>; status?: number | string | (number | string)[]; headers?: Record<string, unknown>; json?: unknown; text?: unknown; html?: unknown; schema?: string | object };
  capture?: Record<string, string>;
}

export interface InsertStep {
  insert: string;
  rows: Record<string, unknown> | Record<string, unknown>[];
  capture?: Record<string, string>;
}

/** Rows built by `db.make()`: only the columns given are fixed, the rest is filled from the schema. */
export interface MakeStep {
  make: string;
  rows?: Record<string, unknown> | Record<string, unknown>[];
  /** Make this many rows, each with `rows` (a mapping). */
  count?: number;
  capture?: Record<string, string>;
}

/** Faults injected into a stub's answers for the rest of the scenario, like `stub(name).chaos()`. */
export interface ChaosStep {
  chaos: string;
  failFirst?: number;
  errorRate?: number;
  /** HTTP codes, or gRPC statuses (`UNAVAILABLE`) for a gRPC stub. */
  statuses?: (number | string)[];
  networkErrorRate?: number;
  latency?: number | [number, number];
  seed?: number;
}

export interface SqlStep {
  sql: string;
  params?: unknown[];
  expect?: { rows?: unknown[]; count?: number };
  capture?: Record<string, string>;
  within?: number;
}

export interface DbStep {
  db: string;
  where?: Record<string, unknown>;
  orderBy?: string | string[];
  expect?: { rows?: unknown[]; count?: number };
  capture?: Record<string, string>;
  /** Retry for up to this many milliseconds, for effects the app applies asynchronously. */
  within?: number;
}

export interface ReceivedStep {
  received: string;
  call?: string;
  /** A GraphQL operation name, instead of `call`. */
  graphql?: string;
  /** A gRPC method (`package.Service/Method`), instead of `call`. */
  grpc?: string;
  when?: Conditions;
  /** Exact number of matching calls. Default: at least one. */
  times?: number;
  within?: number;
}

/** Expected rows per table: a count, or a list of subset rows. */
export type ChangeSpec = { inserted?: number | unknown[]; updated?: number | unknown[]; deleted?: number | unknown[] };

/**
 * The database changed exactly in these tables since the scenario started (or
 * the last checkpoint). Tables that aren't listed must be unchanged.
 */
export interface ChangesStep {
  changes: Record<string, ChangeSpec>;
  within?: number;
  /** Columns or tables to leave out: `updated_at`, `orders.synced_at`, `sessions.*`. */
  ignore?: string[];
}

/** Wait until the app (or `from:` a service) prints a line matching `log` (a regex) during the scenario. */
export interface LogStep {
  log: string;
  from?: string;
  /** Milliseconds to wait. Default 5000. */
  within?: number;
}

/**
 * Calls to stubs happened in this order (others may come in between):
 * `order: ["stripe POST /v1/charges", { stub: mail, call: POST /send, when: { json: { to: a@b.test } } }]`.
 */
export interface OrderStep {
  /** On a gRPC stub: `"billing billing.v1.Billing/Charge"` or `{ stub, grpc, when }`. */
  order: (string | { stub: string; call?: string; grpc?: string; when?: Conditions })[];
  within?: number;
}

/** A file to upload: read from `file` (relative to the scenario file), or `content` given inline. */
export interface FilePart {
  file?: string;
  content?: unknown;
  filename?: string;
  type?: string;
}

/** Define variables for later steps: `set: { orderId: "{{$uuid}}" }`. */
export interface SetStep {
  set: Record<string, unknown>;
}

/** Later `changes` steps only see what happens after this step. */
export interface CheckpointStep {
  checkpoint: true;
}

/** Compare the scenario's trace (requests, stub calls, database changes) with its stored snapshot. */
export interface SnapshotStep {
  snapshot: true;
  /** Keys whose values are masked in addition to dates and UUIDs. */
  mask?: string[];
}

/**
 * The app sent mail matching `mail:` (strings are exact addresses for to/from and substrings
 * otherwise; `{ $regex }` also works). Waits up to `within` ms (default 5000). `capture` reads
 * the last match: `subject`, `text`, `links.0`.
 */
export interface MailStep {
  mail: { to?: unknown; from?: unknown; subject?: unknown; text?: unknown; html?: unknown };
  /** Exact number of matching messages. Default: at least one. */
  times?: number;
  within?: number;
  capture?: Record<string, string>;
}
