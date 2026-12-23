import type { Changes, Row } from "../database/db.js";
import { another, leaves, lists, type Path } from "./values.js";

/** A response of the app, as the scenario got it. */
export interface ResponseSeen {
  endpoint: string;
  status: number;
  text: string;
  json?: unknown;
}

/** What a request changed in the database by the time it was answered. */
export interface WriteSeen {
  endpoint: string;
  status: number;
  changes: Changes;
  /** Primary-key columns of the changed tables. */
  keys: Record<string, string[]>;
}

/** A call the app made to a stub. */
export interface CallSeen {
  stub: string;
  endpoint: string;
  /** A GET or a GraphQL query: that it was made shows in what the app did with the answer. */
  reads: boolean;
  body?: "json" | "form";
  /** The JSON body (a GraphQL call's variables), or the form's fields by their raw names. */
  value?: unknown;
}

export interface Observation {
  responses: ResponseSeen[];
  writes: WriteSeen[];
  calls: CallSeen[];
  /** Rows `db.changes()` lists as inserted when the scenario ends, by table: what a check of their number sees. */
  inserted?: Record<string, number>;
}

/** Which requests of a scenario a fault applies to: every one to this endpoint answered with this status. */
interface Answered {
  endpoint: string;
  status: number;
}

/** One way the app could be wrong. The same `id` in two scenarios is the same bug. */
export type Fault = {
  id: string;
  /** Where it happens, as the report groups them: `POST /polls → 201`, `slack: POST /hook`. */
  at: string;
} & (
  | ({ kind: "status"; to: number } & Answered)
  | ({ kind: "field"; path: Path; volatile?: boolean; type?: string; sample?: unknown } & Answered)
  | ({ kind: "list"; path: Path; length?: number } & Answered)
  | ({ kind: "body" } & Answered)
  | ({ kind: "row"; table: string; count: number; inserted?: number } & Answered)
  | ({ kind: "column"; table: string; column: string; sample?: unknown } & Answered)
  | ({ kind: "update"; table: string; column: string; sample?: unknown } & Answered)
  | ({ kind: "delete"; table: string; count: number; key: Row } & Answered)
  | { kind: "uncalled"; stub: string; endpoint: string }
  | { kind: "twice"; stub: string; endpoint: string; times: number }
  | { kind: "sent"; stub: string; endpoint: string; body: "json" | "form"; path: Path; sample?: unknown }
);

/** Numbers, UUIDs and generated ids (16 characters or more, with a digit). */
const ID = /^(?:\d+|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|(?=[\w-]*\d)[\w-]{16,})$/i;

/** `GET /polls/:id/votes`: the method and path without the query, ids replaced, so that an endpoint is one place. */
export function endpoint(method: string, url: string) {
  const path = url.split("?")[0]!.split("/").map((s) => (ID.test(s) ? ":id" : s)).join("/");
  return `${method.toUpperCase()} ${path}`;
}

const same = (a: unknown, b: unknown) => serialize(a) === serialize(b);
const serialize = (v: unknown) => JSON.stringify(v, (_, x: unknown) => (typeof x === "bigint" ? `${x}n` : x));

/** The value a check could name: only when there was exactly one. */
const sampleOf = (values: unknown[]) => (values.length === 1 ? { sample: values[0] } : {});

/**
 * The bugs worth trying on a scenario that did `seen`. `control` is the same scenario run again: what it
 * didn't repeat is left out, and a value that came out different can't be asked for, only its presence.
 */
export function plan(seen: Observation, control: Observation): Fault[] {
  const again = new Map(faultsOf(control).map((f) => [f.id, f.values]));
  const out: Fault[] = [];
  for (const { values, ...fault } of faultsOf(seen)) {
    if (!again.has(fault.id)) continue;
    if (fault.kind === "row" && seen.inserted?.[fault.table]) fault.inserted = seen.inserted[fault.table];
    if (same(values, again.get(fault.id)) && !(fault.kind === "field" && fault.volatile)) out.push(fault);
    else if (fault.kind === "field") {
      const { sample: _, ...rest } = fault;
      out.push({ ...rest, volatile: true });
    }
  }
  return out;
}

type Found = Fault & { values?: unknown[] };

function faultsOf(o: Observation): Found[] {
  const found = new Map<string, Found>();
  const add = (fault: Found) => {
    const known = found.get(fault.id);
    if (!known) found.set(fault.id, fault);
    else if ((known.kind === "row" || known.kind === "delete") && known.kind === fault.kind) known.count += fault.count;
    else if (known.values && fault.values) {
      known.values.push(...fault.values);
      if ("sample" in known) delete known.sample;
    }
  };
  for (const r of o.responses) responseFaults(r, add);
  for (const w of o.writes) writeFaults(w, add);
  callFaults(o.calls, add);
  return [...found.values()];
}

const place = ({ endpoint, status }: Answered) => ({ at: `${endpoint} → ${status}`, endpoint, status });

function responseFaults(r: ResponseSeen, add: (f: Found) => void) {
  const p = place(r);
  // Failed requests turn into accepted ones and the other way round.
  add({ id: `${p.at}|status`, kind: "status", to: r.status >= 400 ? 200 : 500, ...p });
  // Not the body of an error: scenarios that pin its wording break on every rewording.
  if (r.status >= 400) return;
  if (r.json === undefined || typeof r.json !== "object" || r.json === null) {
    if (r.text) add({ id: `${p.at}|body`, kind: "body", ...p });
    return;
  }
  for (const [key, { path, values }] of leaves(r.json)) {
    if (!path.length) continue;
    const volatile = values.every((v) => another(v) === undefined);
    const type = values[0] === null ? {} : { type: Array.isArray(values[0]) ? "array" : typeof values[0] };
    add({ id: `${p.at}|field|${key}`, kind: "field", path, values, ...type, ...(volatile ? { volatile } : sampleOf(values)), ...p });
  }
  for (const [key, { path, lengths }] of lists(r.json)) add({ id: `${p.at}|list|${key}`, kind: "list", path, ...(lengths.length === 1 ? { length: lengths[0] } : {}), ...p });
}

function writeFaults(w: WriteSeen, add: (f: Found) => void) {
  const p = place(w);
  for (const [table, changes] of Object.entries(w.changes)) {
    const key = w.keys[table] ?? [];
    if (!key.length) continue;
    const columns = (rows: Row[], names: (row: Row) => string[], kind: "column" | "update") => {
      const values = new Map<string, unknown[]>();
      for (const row of rows) {
        for (const c of names(row)) if (!key.includes(c)) values.set(c, [...(values.get(c) ?? []), row[c]]);
      }
      for (const [column, v] of values) {
        if (kind === "column" && v.every((x) => another(x) === undefined)) continue;
        add({ id: `${p.at}|${kind}|${JSON.stringify([table, column])}`, kind, table, column, values: v, ...sampleOf(v), ...p });
      }
    };
    if (changes.inserted.length) {
      add({ id: `${p.at}|row|${table}`, kind: "row", table, count: changes.inserted.length, ...p });
      columns(changes.inserted, Object.keys, "column");
    }
    const changed = new Map(changes.updated.map((u) => [u.after, u.changed]));
    columns([...changed.keys()], (row) => changed.get(row)!, "update");
    if (changes.deleted.length) add({ id: `${p.at}|delete|${table}`, kind: "delete", table, count: changes.deleted.length, key: Object.fromEntries(key.map((k) => [k, changes.deleted[0]![k]])), ...p });
  }
}

function callFaults(calls: CallSeen[], add: (f: Found) => void) {
  const groups = new Map<string, CallSeen[]>();
  for (const c of calls) {
    const at = `${c.stub}: ${c.endpoint}`;
    groups.set(at, [...(groups.get(at) ?? []), c]);
  }
  for (const [at, group] of groups) {
    const { stub, endpoint, reads } = group[0]!;
    if (!reads) {
      add({ id: `${at}|uncalled`, at, kind: "uncalled", stub, endpoint });
      add({ id: `${at}|twice`, at, kind: "twice", stub, endpoint, times: group.length });
    }
    for (const { body, value } of group) {
      if (!body) continue;
      for (const [key, { path, values }] of leaves(value)) {
        if (!path.length || values.every((v) => another(v) === undefined)) continue;
        add({ id: `${at}|sent|${key}`, at, kind: "sent", stub, endpoint, body, path, values, ...sampleOf(values) });
      }
    }
  }
}
