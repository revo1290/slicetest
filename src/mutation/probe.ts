import { observeDbChanges, rowEditor, type Changes, type Db, type Row, type RowEditor } from "../database/db.js";
import type { HttpResponse } from "../protocols/http.js";
import { parseJson, isForm } from "../stubs/request-body.js";
import type { RecordedCall, Stub } from "../stubs/stub.js";
import { endpoint, type CallSeen, type Fault, type Observation, type WriteSeen } from "./faults.js";
import { another, change, type Change } from "./values.js";

/** `--mutate`, or SLICETEST_MUTATE=1 with Vitest. */
export const mutating = (env = process.env) => !!env.SLICETEST_MUTATE && env.SLICETEST_MUTATE !== "0";

interface Traffic {
  readonly db: Db;
  readonly hasDatabase: boolean;
  readonly http: { requests: readonly HttpResponse[] };
  readonly stubs: ReadonlyMap<string, Stub>;
}

/** What a response is changed through: the client builds the rest (`json`, `events`) from it. */
export interface Answer {
  status: number;
  text: string;
}

/** A GraphQL operation is its own endpoint: they all share one path. */
function callEndpoint(call: RecordedCall) {
  const at = endpoint(call.method, call.path);
  return call.graphql ? `${at} (${call.graphql.operation ?? call.graphql.type})` : at;
}

/**
 * Stands where the app meets the scenario, the database and the stubs: notes what a scenario did, and
 * makes the app look as if it had one bug while the scenario runs again.
 */
export class Probe {
  #mode: "off" | "watch" | "again" = "off";
  #writes: WriteSeen[] = [];
  #fault?: Fault;
  #how: Change = "another";
  #applied = false;
  /** Requests in flight; changes made while several are can't be put down to one. */
  #open = new Set<{ alone: boolean }>();

  constructor(private readonly traffic: Traffic) {}

  /** The scenario is being run again, so what it does isn't the run's own result (coverage, annotations). */
  get rerunning() {
    return this.#mode === "again";
  }

  /** Whether the fault found something to change since `again()`. */
  get applied() {
    return this.#applied;
  }

  watch() {
    this.#start("watch");
  }

  again(fault?: Fault, how: Change = "another") {
    this.#start("again", fault, how);
  }

  off() {
    this.#start("off");
  }

  #start(mode: "off" | "watch" | "again", fault?: Fault, how: Change = "another") {
    this.#mode = mode;
    this.#fault = fault;
    this.#how = how;
    this.#applied = false;
    this.#writes = [];
    this.#open.clear();
  }

  /** `seen()`, with how many rows of each table are new to `db.changes()`. */
  async seenInFull(): Promise<Observation> {
    const seen = this.seen();
    if (!seen.writes.length) return seen;
    const changes = await this.traffic.db.changes();
    return { ...seen, inserted: Object.fromEntries(Object.entries(changes).map(([table, c]) => [table, c.inserted.length])) };
  }

  /** What the scenario did since `watch()` or `again()`. */
  seen(): Observation {
    const { http, stubs } = this.traffic;
    return {
      // A redirect followed to a stub has the whole URL: the app didn't answer it.
      responses: http.requests.filter((r) => r.status && r.url.startsWith("/")).map((r) => ({ endpoint: endpoint(r.method, r.url), status: r.status, text: r.text, json: r.json })),
      writes: this.#writes,
      calls: [...stubs.values()].filter((s) => !s.proto).flatMap((s) => s.calls().filter((c) => c.matched).map((c) => callSeen(s.name, c))),
    };
  }

  /**
   * Called before a request to the app; what it returns takes the answer (none when the request failed)
   * and gives back the one the scenario gets.
   */
  async request(method: string, path: string): Promise<((answer?: Answer) => Promise<Answer | undefined>) | undefined> {
    if (this.#mode === "off") return undefined;
    const fault = this.#fault;
    const at = endpoint(method, path);
    const { db, hasDatabase } = this.traffic;
    const stored = fault && "table" in fault;
    const mine = fault && "status" in fault && fault.endpoint === at;
    // A GET is left out: what changes while one is polling is a job's work, not its own.
    const writes = hasDatabase && method !== "GET" && method !== "HEAD" && (fault ? stored && mine : true);
    const turn = { alone: this.#open.size === 0 };
    for (const other of this.#open) other.alone = false;
    this.#open.add(turn);
    const changes = writes ? await observeDbChanges(db) : undefined;
    return async (answer) => {
      this.#open.delete(turn);
      if (!answer) return undefined;
      if (changes && turn.alone && (!fault || (mine && fault.status === answer.status))) {
        const diff = await changes();
        const editor = rowEditor(db)!;
        if (!fault) this.#writes.push({ endpoint: at, status: answer.status, changes: diff, keys: Object.fromEntries(Object.keys(diff).map((t) => [t, editor.key(t)])) });
        else if (await alter(editor, diff, fault)) this.#applied = true;
      }
      return mine && !stored && fault.status === answer.status ? this.#answer(answer, fault) : answer;
    };
  }

  #answer(answer: Answer, fault: Fault): Answer {
    if (fault.kind === "status") {
      this.#applied = true;
      return { ...answer, status: fault.to };
    }
    if (fault.kind === "body") {
      this.#applied = true;
      return { ...answer, text: "" };
    }
    if (fault.kind !== "field" && fault.kind !== "list") return answer;
    const { value, changed } = change(parseJson(answer.text), fault.path, fault.kind === "list" ? "shorter" : this.#how);
    if (!changed) return answer;
    this.#applied = true;
    return { ...answer, text: JSON.stringify(value) };
  }

  /** A call that reached a stub, before a route is looked for: its body as the app "sent" it, and how often it counts. */
  call(stub: string, call: RecordedCall): { body?: string; times: number } {
    const fault = this.#fault;
    if (!fault || !("stub" in fault) || fault.stub !== stub || fault.endpoint !== callEndpoint(call)) return { times: 1 };
    if (fault.kind !== "sent") {
      this.#applied = true;
      return { times: fault.kind === "twice" ? 2 : 0 };
    }
    const body = fault.body === "form" ? formChange(call.body, String(fault.path[0])) : jsonChange(call, fault);
    if (body === undefined) return { times: 1 };
    this.#applied = true;
    return { body, times: 1 };
  }
}

function callSeen(stub: string, call: RecordedCall): CallSeen {
  const base = { stub, endpoint: callEndpoint(call), reads: call.method === "GET" || call.method === "HEAD" || call.graphql?.type === "query" };
  if (call.graphql) return { ...base, body: "json", value: call.graphql.variables };
  if (call.json !== undefined) return { ...base, body: "json", value: call.json };
  const type = call.headers["content-type"];
  if (!isForm(type)) return base;
  const fields = new Map<string, string[]>();
  for (const [k, v] of new URLSearchParams(call.body)) fields.set(k, [...(fields.get(k) ?? []), v]);
  return { ...base, body: "form", value: Object.fromEntries([...fields].map(([k, v]) => [k, v.length === 1 ? v[0] : v])) };
}

function jsonChange(call: RecordedCall, fault: Fault & { kind: "sent" }) {
  const { value, changed } = change(call.json, call.graphql ? ["variables", ...fault.path] : fault.path, "another");
  return changed ? JSON.stringify(value) : undefined;
}

function formChange(body: string, field: string) {
  const fields = [...new URLSearchParams(body)];
  if (!fields.some(([k]) => k === field)) return undefined;
  return new URLSearchParams(fields.map(([k, v]) => [k, k === field ? String(another(v)) : v])).toString();
}

/** Makes the stored rows look as if the app had the bug; false when the database's own constraints rule it out. */
async function alter(editor: RowEditor, changes: Changes, fault: Fault) {
  if (!("table" in fault)) return false;
  const table = changes[fault.table];
  if (!table) return false;
  let done = false;
  const attempt = (edit: Promise<void>) => edit.then(() => (done = true), () => false);
  switch (fault.kind) {
    case "row": {
      // Rows that reference the lost one were written by the same request, and go with it.
      const rest = Object.entries(changes).filter(([t]) => t !== fault.table).flatMap(([t, c]) => c.inserted.map((row) => ({ table: t, row })));
      let left = table.inserted.map((row) => ({ table: fault.table, row }));
      for (let round = 0; left.length && round <= rest.length; round++) {
        const refused: typeof left = [];
        for (const r of left) if (!(await attempt(editor.remove(r.table, r.row)))) refused.push(r);
        left = refused;
        if (left.length) for (const r of rest) await editor.remove(r.table, r.row).catch(() => {});
      }
      return done;
    }
    case "column":
      for (const row of table.inserted) {
        const value = another(row[fault.column]);
        if (value !== undefined) await attempt(editor.set(fault.table, row, { [fault.column]: value }));
      }
      return done;
    case "update":
      for (const u of table.updated) if (u.changed.includes(fault.column)) await attempt(editor.set(fault.table, u.after, { [fault.column]: u.before[fault.column] } as Row));
      return done;
    case "delete":
      for (const row of table.deleted) await attempt(editor.add(fault.table, row));
      return done;
    default:
      return false;
  }
}
