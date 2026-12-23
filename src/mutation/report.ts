import path from "node:path";
import { stringify } from "yaml";
import type { FaultResult, ScenarioCheck } from "./check.js";
import type { Fault } from "./faults.js";
import { showPath, type Path } from "./values.js";

interface Missed extends FaultResult {
  /** The first scenario it was tried on. */
  scenario: { file: string; name: string };
}

export interface MutationSummary {
  total: number;
  caught: number;
  /** Rounded down: 100 is every bug. */
  percent: number;
  missed: Missed[];
  stopped: ScenarioCheck[];
}

/** One bug is one wherever it was tried, and one scenario that notices it is enough. */
export function summarize(checks: ScenarioCheck[]): MutationSummary {
  const byId = new Map<string, Missed>();
  // Files finish in any order; the report shouldn't.
  const ordered = [...checks].sort((a, b) => (a.file === b.file ? (a.startedAt ?? 0) - (b.startedAt ?? 0) : a.file < b.file ? -1 : 1));
  for (const check of ordered) {
    for (const r of check.results) {
      const known = byId.get(r.fault.id);
      if (!known) byId.set(r.fault.id, { ...r, scenario: { file: check.file, name: check.name } });
      else {
        known.caught ||= r.caught;
        known.unmissed &&= r.unmissed;
      }
    }
  }
  const all = [...byId.values()];
  const caught = all.filter((r) => r.caught).length;
  return { total: all.length, caught, percent: all.length ? Math.floor((caught * 100) / all.length) : 100, missed: all.filter((r) => !r.caught), stopped: ordered.filter((c) => c.stopped) };
}

/** `--min-score`, or SLICETEST_MIN_SCORE with Vitest. */
export function minScore(env = process.env) {
  const value = env.SLICETEST_MIN_SCORE;
  if (!value) return undefined;
  if (!/^\d+$/.test(value) || Number(value) > 100) throw new Error(`slicetest: --min-score (SLICETEST_MIN_SCORE) takes a whole percentage from 0 to 100, got "${value}"`);
  return Number(value);
}

/** Why a full run doesn't meet `--min-score`; undefined when it does. */
export function belowScore(s: MutationSummary, min?: number) {
  if (!min) return undefined;
  if (s.total === 0) return `no bug was tried, so --min-score ${min} isn't met`;
  return s.percent < min ? `the scenarios notice ${s.percent}% of the bugs tried, below --min-score ${min}` : undefined;
}

function groupBy<T, K>(list: T[], key: (item: T) => K) {
  const out = new Map<K, T[]>();
  for (const item of list) {
    const k = key(item);
    const group = out.get(k);
    if (group) group.push(item);
    else out.set(k, [item]);
  }
  return out;
}

/** What one check could notice: a response, a table's rows, a stub's calls. */
interface Target {
  key: string;
  missed: Missed[];
}

export function formatMutation(s: MutationSummary, root: string): { text: string; markdown: string } {
  const where = (c: { file: string; name: string }) => `${path.relative(root, c.file).replace(/\\/g, "/")} (${c.name})`;
  const places = groupBy(s.missed, (m) => m.fault.at);
  const bugs = `${s.total} bug${s.total === 1 ? "" : "s"}`;
  const score = `the scenarios notice ${s.missed.length ? `${s.caught} of ${bugs}` : s.total === 1 ? "the 1 bug tried" : `all ${bugs}`} (${s.percent}%)`;
  const lines = [
    s.total === 0
      ? "slicetest: no bugs to try: the scenarios that passed got no response, wrote no row and made no stub call."
      : `slicetest: ${score}.${s.missed.length ? " They all still pass when the app does this:" : ""}`,
  ];
  const rows: string[] = [];
  const cell = (s: string) => s.replace(/[\\|]/g, "\\$&");
  for (const [at, missed] of places) {
    lines.push("", at);
    const said: string[] = [];
    for (const target of targets(missed)) {
      const what = describe(target.missed);
      said.push(...what);
      const check = suggestion(target.missed);
      lines.push(...what.map((w) => `  ✗ ${w}`), ...(check ? [`    check  ${check}`] : []));
    }
    lines.push(`  tried in ${where(missed[0]!.scenario)}`);
    rows.push(`| \`${cell(at)}\` | ${said.map(cell).join("<br>")} |`);
  }
  if (s.stopped.length) lines.push("", "Not tried:", ...s.stopped.map((c) => `  ${where(c)}: ${c.stopped}`));
  const markdown = s.total ? [`### slicetest: ${score}`, "", ...(rows.length ? ["| Where | Nothing fails when the app |", "|---|---|", ...rows, ""] : [])].join("\n") : "";
  return { text: `${lines.join("\n")}\n`, markdown };
}

function targets(missed: Missed[]): Target[] {
  const groups = groupBy(missed, ({ fault }) => ("table" in fault ? fault.table : ""));
  return [...groups].map(([key, list]) => ({ key, missed: list }));
}

function describe(missed: Missed[]): string[] {
  const names = (list: Missed[]) => list.map(({ fault: f }) => ("column" in f ? f.column : "path" in f ? showPath(f.path) || "body" : "")).join(", ");
  const groups = groupBy(missed, (m) => (m.fault.kind === "field" ? (m.unmissed ? "absent" : "field") : m.fault.kind));
  return [...groups].map(([kind, list]) => {
    const f = list[0]!.fault;
    switch (kind) {
      case "status":
        return f.kind === "status" ? `answers ${f.to} instead of ${f.status}` : "";
      case "absent":
        return `leaves ${names(list)} out of the response`;
      case "field":
        return `answers another ${names(list)}`;
      case "list":
        return `leaves the last entry out of ${names(list)}`;
      case "body":
        return "answers with an empty body";
      case "row":
        return f.kind === "row" ? `doesn't store the new ${f.table} row${f.count === 1 ? "" : "s"}` : "";
      case "column":
        return `stores another ${names(list)} in ${"table" in f ? f.table : ""}`;
      case "update":
        return `leaves ${names(list)} of ${"table" in f ? f.table : ""} as it was`;
      case "delete":
        return `doesn't delete the ${f.kind === "delete" ? `${f.table} row${f.count === 1 ? "" : "s"}` : ""}`;
      case "uncalled":
        return "never makes the call";
      case "twice":
        return "makes the call twice";
      case "sent":
        return `sends another ${names(list)}`;
    }
  });
}

/** A value whose type is all a check can ask for: it changes from run to run, or the redactor hides it. */
class OfType {
  constructor(readonly type: string) {}
}

/** The check that would notice these, as a line for the kind of file the scenario is in; undefined when none fits on one. */
function suggestion(missed: Missed[]): string | undefined {
  const yaml = /\.ya?ml$/i.test(missed[0]!.scenario.file);
  const faults = missed.map((m) => m.fault);
  const f = faults[0]!;
  if ("stub" in f) return callCheck(yaml, f, faults);
  if ("table" in f) return rowCheck(yaml, f.table, faults);
  const status = faults.find((x) => x.kind === "status")?.status;
  const fields = faults.flatMap((x) => (x.kind === "field" ? [[x.path, x.sample !== undefined ? x.sample : x.type ? new OfType(x.type) : undefined] as const] : []));
  const lengths = faults.flatMap((x) => (x.kind === "list" && x.length !== undefined && x.path.length ? [[x.path, x.length] as const] : []));
  if (yaml) {
    const json = nested([...fields, ...lengths.map(([p, n]) => [p, { $len: n }] as const)]);
    return status || json ? `expect: ${flow({ ...(status ? { status } : {}), ...(json ? { json } : {}) })}` : undefined;
  }
  const json = nested(fields);
  const checks = [
    ...(status ? [`expect(res).toHaveStatus(${status});`] : []),
    ...(json ? [`expect(res.json).toMatchObject(${literal(json)});`] : []),
    ...lengths.filter(([p]) => !p.includes(null)).map(([p, n]) => `expect(res.json${(p as string[]).map((k) => (/^[A-Za-z_$][\w$]*$/.test(k) ? `.${k}` : `[${JSON.stringify(k)}]`)).join("")}).toHaveLength(${n});`),
  ];
  return checks.join(" ") || undefined;
}

function rowCheck(yaml: boolean, table: string, faults: Fault[]) {
  const row = (where: Record<string, unknown>, count: number) => (yaml ? `- ${flow({ db: table, where, expect: { count } })}` : `await expect(db).toHaveRow(${literal(table)}, ${literal(where)}, ${count});`);
  const checks: string[] = [];
  const where = Object.fromEntries(faults.flatMap((f) => ((f.kind === "column" || f.kind === "update") && f.sample !== undefined && (f.sample === null || typeof f.sample !== "object") ? [[f.column, f.sample]] : [])));
  if (Object.keys(where).length) checks.push(row(where, 1));
  // Counted, not named: the columns are checked already, or no single value stands for them.
  const inserted = faults.find((f) => f.kind === "row")?.inserted;
  if (inserted && !Object.keys(where).length) checks.push(yaml ? `- ${flow({ changes: { [table]: { inserted } } })}` : `expect((await db.changes())[${literal(table)}]?.inserted).toHaveLength(${inserted});`);
  const deleted = faults.find((f) => f.kind === "delete");
  if (deleted?.kind === "delete") checks.push(row(deleted.key, 0));
  return checks.join(yaml ? "\n           " : " ") || undefined;
}

function callCheck(yaml: boolean, f: Fault & { stub: string }, faults: Fault[]) {
  const [, method, url, operation] = /^(\S+) (.+?)(?: \((.+)\))?$/.exec(f.endpoint)!;
  const twice = faults.find((x) => x.kind === "twice");
  const times = twice?.kind === "twice" ? twice.times : undefined;
  const sent = faults.filter((x) => x.kind === "sent");
  const fields = nested(sent.map((x) => [x.path, x.sample] as const));
  // A form's `metadata[order]` is nested in what a check compares.
  const form = sent.some((x) => x.body === "form");
  const body = fields && !(form && Object.keys(fields).some((k) => k.includes("["))) ? { [form ? "form" : "json"]: fields } : undefined;
  if (yaml) {
    const when = operation ? fields && { variables: fields } : body;
    return `- ${flow({ received: f.stub, ...(operation ? { graphql: operation } : { call: `${method} ${url}` }), ...(times ? { times } : {}), ...(when ? { when } : {}) })}`;
  }
  const stub = `expect(stub(${literal(f.stub)}))`;
  if (operation) return `${stub}.toHaveReceivedGraphQL(${literal(operation)}${fields ? `, ${literal(fields)}` : ""});`;
  return `${stub}.${times ? `toHaveReceivedTimes(${times}, ` : "toHaveReceived("}${literal(method)}, ${literal(url)}${body ? `, ${literal(body)}` : ""});`;
}

/** The object with these values at these paths. Those inside a list are left out: a check of one names every entry. */
function nested(entries: (readonly [Path, unknown])[]) {
  const out: Record<string, unknown> = {};
  for (const [at, value] of entries) {
    if (value === undefined || at.includes(null)) continue;
    let node = out;
    for (const key of at.slice(0, -1) as string[]) {
      if (!Object.hasOwn(node, key)) define(node, key, {});
      node = node[key] as Record<string, unknown>;
    }
    define(node, at.at(-1) as string, value);
  }
  return Object.keys(out).length ? out : undefined;
}

function define(node: object, key: string, value: unknown) {
  Object.defineProperty(node, key, { value, enumerable: true, writable: true, configurable: true });
}

function flow(value: object) {
  const plain = (v: unknown): unknown =>
    v instanceof OfType ? { $type: v.type } : v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : v;
  return stringify(plain(value), { collectionStyle: "flow", lineWidth: 0 }).trim();
}

const CONSTRUCTORS: Record<string, string> = { string: "String", number: "Number", boolean: "Boolean", object: "Object", array: "Array" };

function literal(v: unknown): string {
  if (v instanceof OfType) return `expect.any(${CONSTRUCTORS[v.type]})`;
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const entries = Object.entries(v).map(([k, x]) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${literal(x)}`);
    return entries.length ? `{ ${entries.join(", ")} }` : "{}";
  }
  return JSON.stringify(v);
}
