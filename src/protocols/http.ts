import { encodeForm, formRequest, type SubmitOptions } from "./form.js";
import { lookupHost } from "../network/host-routing.js";
import { describePayload, sent, timeline } from "../reporting/timeline.js";
import { signWebhook, webhookBody, type WebhookOptions } from "./webhook.js";

export interface HttpResponse {
  method: string;
  url: string;
  status: number;
  headers: Headers;
  text: string;
  /** Parsed JSON body, or undefined when the body isn't JSON. */
  json: any;
  /** Wall-clock time of the request in milliseconds. */
  durationMs: number;
  /** The events of a `text/event-stream` response (data parsed as JSON when it is JSON); undefined for other responses. */
  events?: ServerEvent[];
}

/** One server-sent event of a response. */
export interface ServerEvent {
  /** The `event:` field; undefined for unnamed (`message`) events. */
  event?: string;
  /** The `data:` lines joined by newlines, parsed as JSON when they are JSON (`[DONE]` stays a string). */
  data: any;
  id?: string;
}

/** Events of a `text/event-stream` body, as the HTML spec's parser dispatches them. */
export function parseEvents(text: string): ServerEvent[] {
  const out: ServerEvent[] = [];
  let data: string[] = [];
  let event: string | undefined;
  let id: string | undefined;
  for (const line of `${text}\n`.split(/\r\n|\r|\n/)) {
    if (line === "") {
      if (data.length) {
        const raw = data.join("\n");
        let parsed: unknown = raw;
        try {
          parsed = JSON.parse(raw);
        } catch {}
        out.push({ ...(event ? { event } : {}), data: parsed, ...(id !== undefined ? { id } : {}) });
      }
      data = [];
      event = undefined;
      continue;
    }
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "data") data.push(value);
    else if (field === "event") event = value;
    else if (field === "id" && !value.includes("\0")) id = value;
  }
  return out;
}

type Answer = { status: number; text: string };
/** `--mutate`: told of each request to the app, and returns what turns its answer into the one the scenario gets. */
type Probe = (method: string, path: string) => Promise<((answer?: Answer) => Promise<Answer | undefined>) | undefined>;

/** Not a method: it isn't for scenarios. */
export function probeRequests(client: HttpClient, probe: Probe) {
  probes.set(sessionOf(client), probe);
}

type QueryValue = string | number | boolean;

export interface RequestOptions {
  headers?: Record<string, string>;
  /** A list repeats the parameter: `{ tag: ["a", "b"] }` is `?tag=a&tag=b`. `null` and `undefined` are left out. */
  query?: Record<string, QueryValue | null | (QueryValue | null)[] | undefined>;
  /** Follow redirects instead of returning the 3xx response. Default false. */
  follow?: boolean;
  /** Fail the request when the app hasn't answered within this many ms, naming it, instead of the whole test timing out. */
  timeout?: number;
}

/** Per-scenario state shared by a client and every client derived from it with `with()`. */
class Session {
  /** Stub base URLs of intercepted hosts, which redirects may lead to (an OAuth provider's login page). */
  external = new Map<string, string>();
  cookies = new Map<string, string>();
  /** The Path each cookie was set for; a cookie without one (added by hand) goes everywhere. */
  cookiePaths = new Map<string, string>();
  /** When a cookie set with Max-Age or Expires stops being sent (epoch ms). */
  cookieExpiry = new Map<string, number>();
  history: HttpResponse[] = [];
  /** Every request of the scenario, for trace() and diagrams; `history` keeps only the last few for failure output. */
  requests: HttpResponse[] = [];
  listeners: ((res: HttpResponse) => void)[] = [];
  /** Requests sent and not yet answered. */
  pending = new Set<{ method: string; url: string; started: number }>();
  /** Counts `reset()`s: an answer to a request from before the last one belongs to no scenario. */
  generation = 0;
}

const sessions = new WeakMap<HttpClient, Session>();

/** Requests still waiting for their answer, oldest first. Not a method: it is for the failure output. */
export function pendingRequests(client: HttpClient) {
  const now = performance.now();
  return [...(sessions.get(client)?.pending ?? [])].map(({ method, url, started }) => ({ method, url, waitedMs: Math.round(now - started) }));
}

const probes = new WeakMap<Session, Probe>();

let sessionOf: (client: HttpClient) => Session;

const HISTORY = 20;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** A redirected request that lost its body must not keep claiming a content type. */
function withoutContentType(headers: Record<string, string> | undefined, body: unknown) {
  if (body !== undefined || !headers) return headers;
  return Object.fromEntries(Object.entries(headers).filter(([k]) => k.toLowerCase() !== "content-type"));
}

/** HTTP client bound to the app under test. Keeps cookies for the duration of a scenario. */
export class HttpClient {
  #session: Session;

  static {
    sessionOf = (client) => client.#session;
  }

  constructor(
    readonly baseUrl: string,
    private readonly defaults: RequestOptions = {},
    session = new Session(),
  ) {
    this.#session = session;
    sessions.set(this, session);
  }

  /** A client that adds `opts` (e.g. an auth header) to every request, sharing this one's cookies. */
  with(opts: RequestOptions) {
    return new HttpClient(this.baseUrl, merge(this.defaults, opts), this.#session);
  }

  /**
   * Wrap fields to be sent as `application/x-www-form-urlencoded`. A list repeats the key (`to=a&to=b`,
   * as an HTML form sends it), and nested objects use bracket keys (`metadata[order]=7`,
   * `items[0][price]=p_1`), as Rails, PHP and Stripe read them. `null` / `undefined` are left out.
   */
  form(fields: Record<string, unknown>) {
    return encodeForm(fields);
  }

  get(path: string, opts?: RequestOptions) {
    return this.request("GET", path, undefined, opts);
  }
  head(path: string, opts?: RequestOptions) {
    return this.request("HEAD", path, undefined, opts);
  }
  delete(path: string, opts?: RequestOptions) {
    return this.request("DELETE", path, undefined, opts);
  }
  post(path: string, body?: unknown, opts?: RequestOptions) {
    return this.request("POST", path, body, opts);
  }
  put(path: string, body?: unknown, opts?: RequestOptions) {
    return this.request("PUT", path, body, opts);
  }
  patch(path: string, body?: unknown, opts?: RequestOptions) {
    return this.request("PATCH", path, body, opts);
  }

  /**
   * Submit a form of `page` (a response from the app) as a browser with JavaScript off would:
   * hidden fields such as CSRF tokens or a Next.js server action's id are sent along,
   * plus the pressed button and the values you type.
   * `http.submit(await http.get("/signup"), { button: "Sign up", fields: { email: "a@b.test" } })`.
   */
  async submit(page: HttpResponse, opts: SubmitOptions & RequestOptions = {}): Promise<HttpResponse> {
    const { button, form, fields, ...request } = opts;
    let built: ReturnType<typeof formRequest>;
    try {
      built = formRequest(page.text, { button, form, fields });
    } catch (e) {
      // A redirect or an error page is the usual reason there is no such form.
      (e as Error).message += `\n(the page: ${page.method} ${page.url} → ${page.status}${REDIRECTS.has(page.status) ? `, a redirect to ${page.headers.get("location")}; request it with follow: true` : ""})`;
      throw e;
    }
    const { method, action, body } = built;
    const target = new URL(action, new URL(page.url, this.baseUrl));
    target.hash = "";
    return this.request(method, target.pathname + target.search, body, request);
  }

  /**
   * POST `payload` to the app as `provider` would deliver it, signed with `secret`:
   * `http.webhook("/webhooks/stripe", event, { provider: "stripe", secret: "whsec_test" })`.
   * `{ invalidSignature: true }` and `{ stale: true }` make deliveries the app must refuse.
   */
  webhook(path: string, payload: unknown, opts: WebhookOptions) {
    const { body, type } = webhookBody(payload, opts.provider);
    const url = opts.url ?? new URL(path, this.baseUrl).href;
    return this.request("POST", path, body, { headers: mergeHeaders({ "content-type": type, ...signWebhook(body, { ...opts, url }) }, opts.headers) });
  }

  /**
   * Send a GraphQL operation to the app: `http.graphql("query { poll(id: 1) { title } }")`,
   * `http.graphql(CREATE_POLL, { title: "Tea?" })`. Posts `{ query, variables, operationName }` to
   * `/graphql` (`path` for another endpoint). Pair with `toHaveGraphQLData()`, since GraphQL
   * servers answer errors with status 200.
   */
  graphql(query: string, variables?: Record<string, unknown>, opts: RequestOptions & { path?: string; operationName?: string } = {}) {
    const { path = "/graphql", operationName, ...request } = opts;
    return this.request("POST", path, { query, ...(variables ? { variables } : {}), ...(operationName ? { operationName } : {}) }, request);
  }

  /**
   * Run `send` `n` times at once and wait for every response, to provoke races
   * (double bookings, lost updates). Pair with `toHaveStatuses({ 201: 1, 409: n - 1 })`
   * and a check of the database. Requests are released together once all are prepared.
   */
  async concurrently(n: number, send: (i: number) => Promise<HttpResponse>): Promise<HttpResponse[]> {
    if (!Number.isInteger(n) || n < 1) throw new Error(`slicetest: concurrently() needs a positive number of requests, got ${n}`);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const all = Promise.all(Array.from({ length: n }, (_, i) => gate.then(() => send(i))));
    release();
    return all;
  }

  /**
   * Strings, URLSearchParams, FormData, Blob, ArrayBuffer and typed arrays are sent as-is; anything else is sent as JSON.
   * With `follow`, redirects are followed here rather than by fetch, so cookies set along the way are kept
   * (a login answering 302 + Set-Cookie) and nothing is sent outside the app: a redirect elsewhere is returned.
   */
  async request(method: string, path: string, body?: unknown, options: RequestOptions = {}): Promise<HttpResponse> {
    const opts = merge(this.defaults, options);
    // Fetch upper-cases get and put but not patch, so `request("patch", …)` went out as "patch".
    method = method.toUpperCase();
    let url = new URL(path, this.baseUrl);
    if (url.origin !== new URL(this.baseUrl).origin) {
      throw new Error(`slicetest: http only talks to the app under test; "${path}" resolves to ${url.origin}`);
    }
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      // `null` too: a value captured from JSON (`next_cursor: null`) would otherwise go out as the text "null".
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) {
        url.searchParams.delete(k);
        for (const item of v) if (item !== null && item !== undefined) url.searchParams.append(k, String(item));
      } else url.searchParams.set(k, String(v));
    }

    const { generation } = this.#session;
    let res = await this.#send(method, url, body, opts, generation);
    for (let hops = 0; opts.follow && REDIRECTS.has(res.status) && hops < 20; hops++) {
      const location = res.headers.get("location");
      if (!location) break;
      const next = new URL(location, url);
      // Like a browser: on to the app, or to a host a stub stands in for; anywhere else is returned.
      if (next.origin !== new URL(this.baseUrl).origin && lookupHost(this.#session.external, next.hostname) === undefined) break;
      // Fetch's rules: 303 makes anything but HEAD a GET, 301/302 only a POST; the rest repeat the request as it was.
      const toGet = res.status === 303 ? method !== "HEAD" : (res.status === 301 || res.status === 302) && method === "POST";
      if (toGet) {
        method = "GET";
        body = undefined;
      }
      url = next;
      res = await this.#send(method, url, body, { ...opts, headers: withoutContentType(opts.headers, body) }, generation);
    }
    return res;
  }

  async #send(method: string, url: URL, body: unknown, opts: RequestOptions, generation: number): Promise<HttpResponse> {
    const waiting = { method, url: url.pathname + url.search, started: performance.now() };
    this.#session.pending.add(waiting);
    try {
      return await this.#exchange(method, url, body, opts, generation);
    } finally {
      this.#session.pending.delete(waiting);
    }
  }

  async #exchange(method: string, url: URL, body: unknown, opts: RequestOptions, generation: number): Promise<HttpResponse> {
    const headers = new Headers(opts.headers);
    const stub = url.origin === new URL(this.baseUrl).origin ? undefined : lookupHost(this.#session.external, url.hostname);
    // The app's cookies stay with the app; the stub is reached at its own address.
    const target = stub ? new URL(url.pathname + url.search, stub) : url;
    if (!stub && !headers.has("cookie")) {
      const cookie = this.#cookieHeader(url.pathname);
      if (cookie) headers.set("cookie", cookie);
    }
    let payload: BodyInit | undefined;
    if (
      body === undefined ||
      typeof body === "string" ||
      body instanceof URLSearchParams ||
      body instanceof FormData ||
      body instanceof Blob ||
      body instanceof ArrayBuffer ||
      ArrayBuffer.isView(body)
    ) {
      payload = body as BodyInit | undefined;
    } else {
      payload = JSON.stringify(body);
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
    }

    const probed = stub ? undefined : await probes.get(this.#session)?.(method, url.pathname);
    const started = performance.now();
    const request = { headers: Object.fromEntries(headers), body: describePayload(payload) };
    let res: Response;
    try {
      res = await fetch(target, { method, headers, body: payload, redirect: "manual", signal: opts.timeout ? AbortSignal.timeout(opts.timeout) : undefined });
    } catch (e) {
      const cause = (e as { cause?: { code?: string } }).cause?.code;
      const failed: HttpResponse = { method, url: url.pathname + url.search, status: 0, headers: new Headers(), text: `${e}${cause ? ` (${cause})` : ""}`, json: undefined, durationMs: Math.round(performance.now() - started) };
      timeline.set(failed, { start: started, end: performance.now() });
      sent.set(failed, request);
      this.#record(failed, generation);
      await probed?.();
      throw new Error(`slicetest: ${method} ${failed.url}: ${requestFailure(e, cause, opts.timeout)}`, { cause: e });
    }
    // A cookie from the previous scenario's late answer would log the next one in.
    if (!stub && generation === this.#session.generation) for (const cookie of res.headers.getSetCookie()) this.#storeCookie(cookie, url.pathname);
    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      // The timeout also covers the body: a stream that never ends, or an app that stalls halfway.
      const type = res.headers.get("content-type");
      const failed: HttpResponse = { method, url: stub ? url.href : url.pathname + url.search, status: res.status, headers: res.headers, text: "", json: undefined, durationMs: Math.round(performance.now() - started) };
      timeline.set(failed, { start: started, end: performance.now() });
      sent.set(failed, request);
      this.#record(failed, generation);
      await probed?.();
      const why =
        (e as Error).name === "TimeoutError"
          ? `answered ${res.status}${type ? ` (${type})` : ""} but the body didn't finish within ${opts.timeout}ms (http timeout)${/event-stream/i.test(type ?? "") ? "; the event stream has to end for its events to be checked" : ""}`
          : `the connection broke while reading the ${res.status} response's body: ${(e as Error).message}`;
      throw new Error(`slicetest: ${method} ${failed.url}: ${why}`, { cause: e });
    }
    const durationMs = Math.round(performance.now() - started);
    const ended = performance.now();
    const answer = (await probed?.({ status: res.status, text })) ?? { status: res.status, text };
    text = answer.text;
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {}
    const out: HttpResponse = {
      method,
      url: stub ? url.href : url.pathname + url.search,
      status: answer.status,
      headers: res.headers,
      text,
      json,
      durationMs,
      ...(/^text\/event-stream\b/i.test(res.headers.get("content-type") ?? "") ? { events: parseEvents(text) } : {}),
    };
    timeline.set(out, { start: started, end: ended });
    sent.set(out, request);
    const current = this.#record(out, generation);
    // Listeners (contract checks, coverage) are about the app's responses only.
    if (!stub && current) for (const listener of this.#session.listeners) listener(out);
    return out;
  }

  /** Call `fn` with every response this client (or one derived with `with()`) receives. */
  onResponse(fn: (res: HttpResponse) => void) {
    this.#session.listeners.push(fn);
  }

  /** Keep `res` as this scenario's; false when the scenario it was sent in is over. */
  #record(res: HttpResponse, generation: number) {
    if (generation !== this.#session.generation) return false;
    this.#session.requests.push(res);
    this.#session.history.push(res);
    if (this.#session.history.length > HISTORY) this.#session.history.shift();
    return true;
  }

  /** Let redirects to `host` continue to the stub at `stubUrl`, as they would to the real host in a browser. */
  intercept(host: string, stubUrl: string) {
    this.#session.external.set(host.toLowerCase(), stubUrl);
  }

  /** Cookies the app has set during this scenario (minus expired ones). Mutations are sent with later requests. */
  get cookies() {
    this.#dropExpired();
    return this.#session.cookies;
  }

  clearCookies() {
    this.#session.cookies.clear();
    this.#session.cookiePaths.clear();
    this.#session.cookieExpiry.clear();
  }

  #dropExpired() {
    const { cookies, cookiePaths, cookieExpiry } = this.#session;
    const now = Date.now();
    for (const [name, at] of cookieExpiry) {
      if (at > now) continue;
      cookies.delete(name);
      cookiePaths.delete(name);
      cookieExpiry.delete(name);
    }
  }

  /** Requests made during the current scenario, oldest first (last 20). */
  get history(): readonly HttpResponse[] {
    return this.#session.history;
  }

  /** Every request made during the current scenario, oldest first. */
  get requests(): readonly HttpResponse[] {
    return this.#session.requests;
  }

  /** Start a new scenario: forget cookies and history. */
  reset() {
    this.clearCookies();
    this.#session.history = [];
    this.#session.requests = [];
    this.#session.pending.clear();
    this.#session.generation++;
  }

  /** Cookies whose Path covers `requestPath`, longest Path first as browsers send them (RFC 6265 5.4). */
  #cookieHeader(requestPath: string) {
    this.#dropExpired();
    const { cookies, cookiePaths } = this.#session;
    return [...cookies]
      .map(([name, value]) => ({ name, value, path: cookiePaths.get(name) ?? "/" }))
      .filter((c) => pathMatches(requestPath, c.path))
      .sort((a, b) => b.path.length - a.path.length)
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");
  }

  #storeCookie(header: string, requestPath: string) {
    const [pair, ...attrs] = header.split(";");
    const eq = pair!.indexOf("=");
    if (eq <= 0) return;
    const name = pair!.slice(0, eq).trim();
    let maxAge: number | undefined;
    let expires: number | undefined;
    let cookiePath: string | undefined;
    for (const a of attrs) {
      const i = a.indexOf("=");
      const k = (i < 0 ? a : a.slice(0, i)).trim().toLowerCase();
      const v = i < 0 ? "" : a.slice(i + 1).trim();
      if (k === "max-age") maxAge = Number(v);
      else if (k === "expires") expires = Date.parse(v);
      else if (k === "path" && v.startsWith("/")) cookiePath = v;
    }
    // Max-Age wins over Expires whichever comes first.
    const expired = maxAge !== undefined && !Number.isNaN(maxAge) ? maxAge <= 0 : expires !== undefined && expires <= Date.now();
    // Keyed by name alone: a second cookie of the same name under another Path replaces the first.
    if (expired) {
      this.#session.cookies.delete(name);
      this.#session.cookiePaths.delete(name);
      this.#session.cookieExpiry.delete(name);
    } else {
      this.#session.cookies.set(name, pair!.slice(eq + 1).trim());
      this.#session.cookiePaths.set(name, cookiePath ?? defaultCookiePath(requestPath));
      const until = maxAge !== undefined && !Number.isNaN(maxAge) ? Date.now() + maxAge * 1000 : expires !== undefined && !Number.isNaN(expires) ? expires : undefined;
      if (until === undefined) this.#session.cookieExpiry.delete(name);
      else this.#session.cookieExpiry.set(name, until);
    }
  }
}

/** A `Set-Cookie` header's cookie and attributes, as `toSetCookie()` and YAML `expect.cookies` compare them. */
export interface SetCookie {
  name: string;
  value: string;
  httpOnly: boolean;
  secure: boolean;
  /** As sent, e.g. `Lax`; undefined when the attribute is missing. */
  sameSite?: string;
  path?: string;
  domain?: string;
  maxAge?: number;
  expires?: string;
  partitioned: boolean;
}

/** The cookies a response sets, by name (the last one wins when a name repeats). */
export function setCookies(res: Pick<HttpResponse, "headers">): Record<string, SetCookie> {
  const out: Record<string, SetCookie> = {};
  for (const header of res.headers.getSetCookie()) {
    const [pair, ...attrs] = header.split(";");
    const eq = pair!.indexOf("=");
    if (eq <= 0) continue;
    const cookie: SetCookie = { name: pair!.slice(0, eq).trim(), value: pair!.slice(eq + 1).trim(), httpOnly: false, secure: false, partitioned: false };
    for (const a of attrs) {
      const i = a.indexOf("=");
      const k = (i < 0 ? a : a.slice(0, i)).trim().toLowerCase();
      const v = i < 0 ? "" : a.slice(i + 1).trim();
      if (k === "httponly") cookie.httpOnly = true;
      else if (k === "secure") cookie.secure = true;
      else if (k === "partitioned") cookie.partitioned = true;
      else if (k === "samesite") cookie.sameSite = v;
      else if (k === "path") cookie.path = v;
      else if (k === "domain") cookie.domain = v;
      else if (k === "max-age") cookie.maxAge = Number(v);
      else if (k === "expires") cookie.expires = v;
    }
    Object.defineProperty(out, cookie.name, { value: cookie, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/** RFC 6265 5.1.4: the request path's directory, e.g. "/auth" for "/auth/login". */
function defaultCookiePath(requestPath: string) {
  const slash = requestPath.lastIndexOf("/");
  return slash <= 0 ? "/" : requestPath.slice(0, slash);
}

/** RFC 6265 5.1.4: "/api" covers "/api" and "/api/x" but not "/apix". */
function pathMatches(requestPath: string, cookiePath: string) {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/";
}

/** Why a request got no response, in terms of what to look at. */
function requestFailure(e: unknown, code: string | undefined, timeout: number | undefined) {
  if ((e as Error).name === "TimeoutError") return `no response within ${timeout}ms (http timeout); the app may be waiting on a stub with a delay, a lock or a slow query`;
  if (code === "ECONNREFUSED") return "connection refused: the app isn't listening (it may have crashed; its output is below)";
  if (code === "ECONNRESET" || code === "UND_ERR_SOCKET") return "the app closed the connection without answering (did it crash or exit?)";
  return `${(e as Error).message}${code ? ` (${code})` : ""}`;
}

function merge(a: RequestOptions, b: RequestOptions): RequestOptions {
  return {
    ...a,
    ...b,
    headers: mergeHeaders(a.headers, b.headers),
    query: { ...a.query, ...b.query },
  };
}

/** Header names are case-insensitive: a later `authorization` replaces an earlier `Authorization` rather than joining it. */
function mergeHeaders(a: Record<string, string> = {}, b: Record<string, string> = {}) {
  const names = new Set(Object.keys(b).map((k) => k.toLowerCase()));
  return { ...Object.fromEntries(Object.entries(a).filter(([k]) => !names.has(k.toLowerCase()))), ...b };
}

/** One line per request, for failure output. */
export function formatHistory(history: readonly HttpResponse[]) {
  return history
    .map((r) => {
      const snippet = r.text.length > 120 ? `${r.text.slice(0, 120)}…` : r.text;
      return `  ${r.method} ${r.url} → ${r.status || "failed"} (${r.durationMs}ms)${snippet ? `  ${snippet.replace(/\s+/g, " ")}` : ""}`;
    })
    .join("\n");
}
