import { readFile } from "node:fs/promises";
import { editDistance } from "../util/edit-distance.js";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { LockWaitError, type Driver, type Row, type Table, type WritableColumn } from "./drivers/driver.js";
import { waitBudget } from "../environment/deadline.js";
import { Factory } from "./factory.js";
import { activeRedactor } from "../reporting/redact.js";
import type { QueryList, QueryLog } from "./query-log.js";
import { sleep } from "../util/sleep.js";

/** Tables that record applied migrations. Truncating them would make tools re-run migrations. */
const MIGRATION_TABLES = [
  "atlas_schema_revisions",
  "schema_migrations",
  "_prisma_migrations",
  "__drizzle_migrations",
  "knex_migrations",
  "knex_migrations_lock",
  "alembic_version",
  "flyway_schema_history",
  "goose_db_version",
  "_sqlx_migrations",
  "__diesel_schema_migrations",
  "django_migrations",
  "databasechangelog",
  "databasechangeloglock",
  "SequelizeMeta",
  "ar_internal_metadata",
  "__EFMigrationsHistory",
];

/** SQL that starts, after comments and parentheses, with a word that reads. */
// Not `/\*[\s\S]*?\*/`: able to run past a comment's end, it backtracked exponentially over many comments.
const READING = /^(?:\s|\(|--[^\n]*(?:\n|$)|\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/|#[^\n]*(?:\n|$))*(?:select|with|explain|show|values|table|describe|desc)\b/i;

/** Rows Django's `migrate` writes through post_migrate, which nothing writes again and no seed can reproduce. */
const DJANGO_TABLES = ["django_content_type", "auth_permission", "django_site"];


/** The longest a reset waits for a lock. Not the scenario's timeout alone: `slicetest session`'s is a day. */
const LOCK_WAIT_MS = 60_000;

/** The database wasn't reset: another connection kept a lock on it. */
export class ResetBlockedError extends Error {}

export type { Row } from "./drivers/driver.js";

/**
 * Column filters. `null` means IS NULL and an array means IN (...);
 * every other value is compared with `=`.
 */
export type Where = Record<string, unknown>;

export interface RowsOptions {
  /** Column(s) to sort by; prefix with `-` for descending. Default: the first column. */
  orderBy?: string | string[];
  limit?: number;
}


/** Rows added, changed and removed in one table. */
export interface TableChanges<T extends Row = Row> {
  inserted: T[];
  /**
   * Matched by primary key (`key`); `changed` lists the columns that differ.
   * Tables without a primary key only report inserts and deletes.
   */
  updated: { key: Row; before: T; after: T; changed: string[] }[];
  deleted: T[];
}

export interface ChangesOptions {
  /** Columns or tables to leave out: `updated_at` (in every table), `orders.synced_at`, `sessions.*`. Added to `db.ignoreChanges`. */
  ignore?: string[];
}

/** Changed tables only, keyed by table name (`schema.table` outside `public`). */
export type Changes = Record<string, TableChanges>;


type Snapshot = Map<string, Row[]>;

// Report snapshots are independent of the checkpoint exposed to tests.
const observers = new WeakMap<Db, () => Promise<() => Promise<Changes>>>();

export async function observeDbChanges(db: Db) {
  return observers.get(db)?.();
}

const counters = new WeakMap<Db, () => Promise<Map<string, number>>>();

/** Rows in each table a reset empties, by table name. Not a method: it isn't for scenarios. */
export async function countRows(db: Db) {
  return (await counters.get(db)?.()) ?? new Map<string, number>();
}

/** Changes rows the app wrote, by primary key. Rejects when a constraint refuses it or the row isn't there. */
export interface RowEditor {
  /** The table's primary-key columns; none when it has no primary key. */
  key(table: string): string[];
  set(table: string, row: Row, columns: Row): Promise<void>;
  remove(table: string, row: Row): Promise<void>;
  add(table: string, row: Row): Promise<void>;
}

const editors = new WeakMap<Db, RowEditor>();

const notes = new WeakMap<Db, () => string | undefined>();

/** What `readOnly()` couldn't keep a statement from, on this database. Not a method, like `countRows()`. */
export function readOnlyNote(db: Db) {
  return notes.get(db)?.();
}

/** Not a method, like `countRows()`: a scenario has `insert()` and SQL. */
export function rowEditor(db: Db) {
  return editors.get(db);
}

/** Test-side handle to the database the app under test is using. */
export class Db {
  #driver: Driver;
  #tables?: Table[];
  /** SQL scripts, or rows per table from a YAML / JSON file. */
  #seeds: (string | [table: string, rows: Row[]][])[] = [];
  /** Contents right after the reset (and seed); undefined means every table was empty. */
  #start?: Snapshot;
  #checkpoint?: Snapshot | "start";
  #factory: Factory;
  #queryLog?: QueryLog;
  /** The last reset was blocked, so there is no start to compare with, and reading may block too. */
  #blocked = false;

  private constructor(
    driver: Driver,
    readonly url: string,
    private readonly opts: { schemas: string[]; keep: string[]; ignoreChanges?: string[]; epoch?: string },
  ) {
    this.#driver = driver;
    observers.set(this, async () => {
      const base = await this.#snapshot();
      return async () => diff(this.#tables ?? [], base, await this.#snapshot(), this.opts.ignoreChanges ?? []);
    });
    counters.set(this, async () => {
      const tables = await this.#listTables();
      const counts = new Map<string, number>();
      if (!tables.length) return counts;
      const results = await driver.queryAll(tables.map((t) => `SELECT count(*) AS n FROM ${t.quoted}`));
      tables.forEach((t, i) => counts.set(t.name, Number(results[i]![0]?.n ?? 0)));
      return counts;
    });
    editors.set(this, this.#editor());
    notes.set(this, () => driver.readOnlyNote?.());
    this.#factory = new Factory(
      (table) => driver.describe(table),
      (table, row) => this.#insertRow(table, row),
      opts.epoch,
    );
  }

  #editor(): RowEditor {
    const d = this.#driver;
    const find = (name: string) => this.#tables?.find((t) => t.name === name);
    const columns = new Map<string, Promise<WritableColumn[]>>();
    /** `row` as a statement takes it: without computed columns, and JSON as text. */
    const writable = async (name: string, row: Row): Promise<Row> => {
      const known = columns.get(name) ?? d.writable(name);
      columns.set(name, known);
      const own = (await known).filter((c) => Object.hasOwn(row, c.name));
      return Object.fromEntries(own.map((c) => [c.name, c.json && row[c.name] !== null ? JSON.stringify(row[c.name]) : row[c.name]]));
    };
    const run = async (name: string, row: Row, verb: (quoted: string, param: (v: unknown) => string) => string) => {
      const table = find(name);
      if (!table?.key.length) throw new Error(`slicetest: ${name} has no primary key`);
      const where = (param: (v: unknown) => string) => ` WHERE ${table.key.map((c) => `${d.column(c)} = ${param(row[c])}`).join(" AND ")}`;
      const bound = async (sql: (param: (v: unknown) => string) => string) => {
        const params: unknown[] = [];
        const text = sql((v) => d.param(params.push(v)));
        return d.query(text, params);
      };
      // A key read back less exactly than it is stored (microseconds) finds nothing, and the edit would pass for done.
      const [found] = await bound((param) => `SELECT count(*) AS n FROM ${table.quoted}${where(param)}`);
      if (Number(found?.n) !== 1) throw new Error(`slicetest: ${name} has no row with this key`);
      await bound((param) => `${verb(table.quoted, param)}${where(param)}`);
    };
    return {
      key: (name) => find(name)?.key ?? [],
      set: async (name, row, columns) => {
        const values = Object.entries(await writable(name, columns));
        if (!values.length) throw new Error(`slicetest: the database computes ${Object.keys(columns).join(", ")} of ${name} itself`);
        await run(name, row, (table, param) => `UPDATE ${table} SET ${values.map(([c, v]) => `${d.column(c)} = ${param(v)}`).join(", ")}`);
      },
      remove: (name, row) => run(name, row, (table) => `DELETE FROM ${table}`),
      add: async (name, row) => void (await d.insert(name, await writable(name, row), true)),
    };
  }

  static async connect(driver: Driver, url: string, opts: { schemas: string[]; keep: string[]; ignoreChanges?: string[]; epoch?: string; seedFiles?: string[] }) {
    await driver.rememberSequences?.();
    const db = new Db(driver, url, opts);
    db.#seeds = await Promise.all((opts.seedFiles ?? []).map(async (file) => {
      const text = await readFile(file, "utf8").catch((e: NodeJS.ErrnoException) => {
        throw new Error(`slicetest: db.seed: cannot read ${file}: ${e.code === "ENOENT" ? "file not found" : e.message}`);
      });
      return /\.(ya?ml|json)$/i.test(file) ? seedRows(file, text) : text;
    }));
    return db;
  }

  async query<T extends Row = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.#driver.query<T>(sql, params);
  }

  /**
   * One statement that only reads, in a transaction the engine keeps read-only: for SQL from a caller
   * that may not write (`slicetest mcp`). On its own connection; on Postgres as a role that may only read.
   */
  async readOnly<T extends Row = Row>(sql: string): Promise<T[]> {
    // Not enough alone (WITH … DELETE passes), and needed beside the transaction (Postgres's COPY … TO PROGRAM reads).
    if (!READING.test(sql)) {
      throw new Error("slicetest: only a query that reads runs here (SELECT, WITH, EXPLAIN, SHOW, VALUES, TABLE or DESCRIBE)");
    }
    return this.#driver.readOnly<T>(sql);
  }

  /** Rows of a table, optionally filtered, ordered by the first column unless `orderBy` is given. */
  async rows<T extends Row = Row>(table: string, where: Where = {}, opts: RowsOptions = {}): Promise<T[]> {
    const { clause, params } = this.#where(where);
    const ident = (c: string) => this.#driver.ident(c);
    const order = [opts.orderBy ?? []]
      .flat()
      .map((c) => (c.startsWith("-") ? `${ident(c.slice(1))} DESC` : ident(c)))
      .join(", ");
    const limit = opts.limit === undefined ? "" : (this.#driver.limit?.(opts.limit) ?? ` LIMIT ${Math.trunc(opts.limit)}`);
    const named = [...Object.keys(where), ...[opts.orderBy ?? []].flat().map((c) => c.replace(/^-/, ""))];
    return this.#named(table, named, () => this.query<T>(`SELECT * FROM ${ident(table)}${clause} ORDER BY ${order || "1"}${limit}`, params));
  }

  /** The single row matching `where`. Throws, listing what was found, unless there is exactly one. */
  async one<T extends Row = Row>(table: string, where: Where = {}): Promise<T> {
    const rows = await this.rows<T>(table, where, { limit: 3 });
    if (rows.length === 1) return rows[0]!;
    const found = rows.length === 0 ? "none" : `${rows.length === 3 ? "3 or more" : rows.length}, e.g.\n${rows.map((r) => `  ${JSON.stringify(activeRedactor().row(table, r))}`).join("\n")}`;
    throw new Error(`slicetest: expected exactly one row in ${table} where ${JSON.stringify(where)}, found ${found}`);
  }

  /** Tagged-template query: values become bind parameters. */
  sql<T extends Row = Row>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]> {
    const text = strings.reduce((acc, s, i) => acc + this.#driver.param(i) + s);
    return this.query<T>(text, values);
  }

  async count(table: string, where: Where = {}): Promise<number> {
    const { clause, params } = this.#where(where);
    const [row] = await this.#named(table, Object.keys(where), () =>
      this.query<{ n: string }>(`SELECT count(*) AS n FROM ${this.#driver.ident(table)}${clause}`, params),
    );
    return Number(row!.n);
  }

  /** Insert rows and return them as stored (with defaults and generated ids). */
  async insert<T extends Row = Row>(table: string, rows: Row | Row[]): Promise<T[]> {
    const list = Array.isArray(rows) ? rows : [rows];
    const out: T[] = [];
    for (const row of list) out.push(...((await this.#insertRow(table, row)) as T[]));
    return out;
  }

  /** An explicit id would otherwise be handed out again by the sequence: the app's next insert would collide. */
  async #insertRow(table: string, row: Row) {
    const stored = await this.#named(table, Object.keys(row), () => this.#driver.insert(table, row));
    await this.#driver.syncSequences?.(table, Object.keys(row));
    return stored;
  }

  /**
   * Insert a row that satisfies the schema, giving only the columns the test cares about.
   * Required columns get a value of their type (enums and `CHECK (... IN (...))` their first
   * allowed value) and required foreign keys a parent row made the same way.
   *
   * ```ts
   * const order = await db.make("orders", { status: "paid" }); // also creates the customer it needs
   * ```
   */
  async make<T extends Row = Row>(table: string, overrides: Row = {}): Promise<T> {
    return (await this.#factory.make(table, overrides)) as T;
  }

  /** `count` rows made like `make()`; `overrides` may depend on the index. */
  async makeMany<T extends Row = Row>(table: string, count: number, overrides: Row | ((i: number) => Row) = {}): Promise<T[]> {
    const out: T[] = [];
    for (let i = 0; i < count; i++) out.push(await this.make<T>(table, typeof overrides === "function" ? overrides(i) : overrides));
    return out;
  }

  /** @internal Set by the runtime when `db.queries` is on. */
  attachQueryLog(log: QueryLog) {
    this.#queryLog = log;
  }

  /**
   * SQL the app ran during this scenario, or only while `fn` ran. Needs `db: { queries: true }`.
   * The test's own `db` calls aren't included.
   *
   * ```ts
   * const queries = await db.queries(() => http.get("/posts"));
   * expect(queries.repeated()).toEqual([]);   // no statement shape ran 3+ times: no N+1
   * expect(queries.length).toBeLessThanOrEqual(3);
   * ```
   */
  async queries(fn?: () => unknown): Promise<QueryList> {
    const log = this.#queryLog;
    if (!log) throw new Error("slicetest: db.queries() needs `db: { queries: true }` in the config (Postgres or MySQL); the app then connects through a proxy that records its SQL.");
    if (!fn) return log.queries();
    const mark = log.mark();
    await fn();
    // Let statements already on the wire arrive.
    await sleep(10);
    return log.queries(mark);
  }

  /** Empty every data table without dropping the app's connections, then re-apply the seed. */
  async reset() {
    // Listed again each time: a table the app or a scenario created since the last reset must be emptied too.
    this.#tables = await this.#listTables();
    const tables = this.#tables;
    await this.#unblocked((wait) => this.#driver.truncate(tables, wait, this.opts));
    this.#factory.reset();
    this.#start = undefined;
    this.#checkpoint = undefined;
    if (this.#seeds.length) await this.#unblocked((wait) => this.#driver.bounded(wait, () => this.#seed()));
  }

  async #seed() {
    for (const seed of this.#seeds) {
      if (typeof seed === "string") await this.#driver.exec(seed);
      else for (const [table, rows] of seed) for (const row of rows) await this.#insertRow(table, row);
    }
    this.#start = await this.#snapshot();
  }

  /** Without a limit, a transaction the app left open held the reset, and every scenario after it, for ever. */
  async #unblocked(run: (waitMs: number) => Promise<void>) {
    const { ms, note } = waitBudget(LOCK_WAIT_MS);
    const wait = Math.max(100, ms);
    const started = performance.now();
    this.#blocked = false;
    try {
      await run(wait);
    } catch (e) {
      if (!(e instanceof LockWaitError)) throw e;
      this.#blocked = true;
      throw new ResetBlockedError(
        `slicetest: couldn't reset the database: another connection still holds a lock on it after ${Math.round(performance.now() - started)}ms${note}. ` +
          "Usually the app, a service or a job they started opened a transaction and never committed or rolled it back." +
          e.holders.map((h) => `\n  ${h}`).join(""),
        { cause: e.cause },
      );
    }
  }

  /**
   * What changed in the database since the scenario started (after the seed),
   * or since the last `checkpoint()`: inserted, updated and deleted rows per table.
   *
   * ```ts
   * await db.checkpoint();                 // ignore the rows the test arranged
   * await http.post("/polls", { ... });
   * expect(await db.changes()).toEqual({ polls: { inserted: [expect.objectContaining({ title: "x" })], updated: [], deleted: [] } });
   * ```
   */
  async changes(opts: ChangesOptions = {}): Promise<Changes> {
    const base = this.#checkpoint === undefined || this.#checkpoint === "start" ? this.#start : this.#checkpoint;
    return diff(this.#tables ?? [], base, await this.#snapshot(), [...(this.opts.ignoreChanges ?? []), ...(opts.ignore ?? [])]);
  }

  /** Make `changes()` report only what happens from now on. */
  async checkpoint() {
    this.#checkpoint = await this.#snapshot();
  }

  /** Changes since the scenario started, regardless of checkpoints. Used for failure output. */
  async changesSinceStart(): Promise<Changes> {
    if (this.#blocked) throw new Error("the database wasn't reset for this scenario");
    return diff(this.#tables ?? [], this.#start, await this.#snapshot(), this.opts.ignoreChanges ?? []);
  }

  /** Every tracked table's rows, in one round trip. */
  async #snapshot(): Promise<Snapshot> {
    const tables = (this.#tables ??= await this.#listTables());
    const snap: Snapshot = new Map();
    const order = (t: Table) => (t.key.length ? ` ORDER BY ${t.key.map((c) => this.#driver.column(c)).join(", ")}` : "");
    const results = await this.#driver.queryAll(tables.map((t) => `SELECT * FROM ${t.quoted}${order(t)}`));
    tables.forEach((t, i) => snap.set(t.name, results[i]!));
    return snap;
  }

  /**
   * Tables to empty: ordinary tables in the configured schemas, minus migration
   * bookkeeping, `keep` (bare or `schema.table`), what Django's migrate fills in
   * and tables owned by extensions such as PostGIS's `spatial_ref_sys`.
   */
  async #listTables(): Promise<Table[]> {
    const tables = await this.#driver.listTables(this.opts.schemas, [...MIGRATION_TABLES.filter((t) => t !== "django_migrations"), ...this.opts.keep]);
    const named = (t: Table) => t.name.split(".").pop()!;
    const django = tables.some((t) => named(t) === "django_migrations");
    return tables.filter((t) => named(t) !== "django_migrations" && !(django && DJANGO_TABLES.includes(named(t))));
  }

  /** Run a helper's statement; an error about a table or column there isn't also lists the ones there are. */
  async #named<T>(table: string, columns: string[], run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (e) {
      // The database's error stands when looking the names up fails too.
      const hint = await this.#hint(table, columns, String((e as Error).message)).catch(() => undefined);
      if (hint) (e as Error).message += `\n  ${hint}`;
      throw e;
    }
  }

  async #hint(table: string, columns: string[], message: string) {
    const shape = await this.#driver.describe(table).catch(() => undefined);
    if (!shape) {
      const tables = (await this.#driver.listTables(this.opts.schemas, [])).map((t) => t.name);
      if (tables.includes(table) || !message.includes(table.split(".").pop()!)) return;
      return `there is no table "${table}" (tables: ${tables.join(", ")})${didYouMean(table, tables)}`;
    }
    const names = shape.columns.map((c) => c.name);
    const unknown = columns.find((c) => !names.includes(c) && message.includes(c));
    if (unknown === undefined) return;
    return `${table} has no column "${unknown}" (columns: ${names.join(", ")})${didYouMean(unknown, names)}`;
  }

  /** `WHERE ...` for a filter: `null` is IS NULL, an array is IN (...), anything else `=`. */
  #where(where: Where) {
    const d = this.#driver;
    const conds: string[] = [];
    const params: unknown[] = [];
    for (const [col, value] of Object.entries(where)) {
      if (value === null || value === undefined) conds.push(`${d.ident(col)} IS NULL`);
      else if (Array.isArray(value)) conds.push(d.inList(col, value, params));
      else {
        params.push(value);
        conds.push(`${d.ident(col)} = ${d.param(params.length)}`);
      }
    }
    return { clause: conds.length ? ` WHERE ${conds.join(" AND ")}` : "", params };
  }

  async close() {
    await this.#driver.close();
  }
}

function didYouMean(name: string, names: string[]) {
  const [best] = names.map((n) => ({ n, d: editDistance(n.toLowerCase(), name.toLowerCase()) })).sort((a, b) => a.d - b.d);
  return best && best.d <= 2 ? `; did you mean "${best.n}"?` : "";
}

/** A data seed file: `table: [rows]`, in file order; each row a mapping of columns. */
export function seedRows(file: string, text: string): [string, Row[]][] {
  let doc: unknown;
  try {
    doc = path.extname(file).toLowerCase() === ".json" ? JSON.parse(text) : parseYaml(text);
  } catch (e) {
    throw new Error(`slicetest: seed ${file}: ${(e as Error).message}`);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error(`slicetest: seed ${file} must map tables to rows, e.g. plans: [{ id: 1, name: free }]`);
  return Object.entries(doc).map(([table, rows]) => {
    if (!Array.isArray(rows) || !rows.every((r) => r && typeof r === "object" && !Array.isArray(r))) {
      throw new Error(`slicetest: seed ${file}: "${table}" must be a list of rows, e.g. ${table}: [{ id: 1, name: free }]`);
    }
    return [table, rows as Row[]];
  });
}

/**
 * What `ignore` leaves out of one table: `"*"` for the whole table, else the columns.
 * `updated_at` is that column in every table, `orders.synced_at` in one, `sessions.*` the whole table
 * (the last segment is the column, so `billing.invoices.*` works for other schemas).
 */
export function ignored(ignore: readonly string[], table: string): "*" | Set<string> {
  const columns = new Set<string>();
  for (const entry of ignore) {
    const dot = entry.lastIndexOf(".");
    if (dot === -1) {
      columns.add(entry);
      continue;
    }
    const t = entry.slice(0, dot);
    if (t !== table && !(t === table.split(".").pop() && !t.includes("."))) continue;
    const column = entry.slice(dot + 1);
    if (column === "*") return "*";
    columns.add(column);
  }
  return columns;
}

function diff(tables: Table[], before: Snapshot | undefined, after: Snapshot, ignore: readonly string[] = []): Changes {
  const out: Changes = {};
  for (const table of tables) {
    const skip = ignored(ignore, table.name);
    if (skip === "*") continue;
    const strip = (rows: Row[]) => (skip.size ? rows.map((r) => Object.fromEntries(Object.entries(r).filter(([c]) => !skip.has(c)))) : rows);
    const a = strip(before?.get(table.name) ?? []);
    const b = strip(after.get(table.name) ?? []);
    const changes = table.key.length > 0 ? diffByKey(a, b, table.key) : diffAsBags(a, b);
    if (changes.inserted.length || changes.updated.length || changes.deleted.length) out[table.name] = changes;
  }
  return out;
}

function diffByKey(before: Row[], after: Row[], key: string[]): TableChanges {
  const keyOf = (r: Row) => serialize(key.map((k) => r[k]));
  const old = new Map(before.map((r) => [keyOf(r), r]));
  const changes: TableChanges = { inserted: [], updated: [], deleted: [] };
  for (const row of after) {
    const k = keyOf(row);
    const prev = old.get(k);
    old.delete(k);
    if (!prev) {
      changes.inserted.push(row);
      continue;
    }
    const changed = [...new Set([...Object.keys(prev), ...Object.keys(row)])].filter((c) => serialize(prev[c]) !== serialize(row[c]));
    if (changed.length) changes.updated.push({ key: Object.fromEntries(key.map((k) => [k, row[k]])), before: prev, after: row, changed });
  }
  changes.deleted.push(...old.values());
  return changes;
}

/** Without a primary key, rows are compared as a multiset: an update shows up as a delete plus an insert. */
function diffAsBags(before: Row[], after: Row[]): TableChanges {
  const left = new Map<string, Row[]>();
  for (const r of before) {
    const k = serialize(r);
    left.set(k, [...(left.get(k) ?? []), r]);
  }
  const inserted: Row[] = [];
  for (const r of after) {
    const same = left.get(serialize(r));
    if (same?.length) same.pop();
    else inserted.push(r);
  }
  return { inserted, updated: [], deleted: [...left.values()].flat() };
}

function serialize(v: unknown) {
  return JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));
}

/** Short summary of `changes()` for failure output. */
export function formatChanges(changes: Changes, maxRows = 3) {
  const lines: string[] = [];
  const show = (sign: string, rows: unknown[]) => {
    for (const r of rows.slice(0, maxRows)) lines.push(`    ${sign} ${truncate(serialize(r))}`);
    if (rows.length > maxRows) lines.push(`    ${sign} …and ${rows.length - maxRows} more`);
  };
  for (const [table, c] of Object.entries(changes)) {
    const counts = [
      c.inserted.length && `${c.inserted.length} inserted`,
      c.updated.length && `${c.updated.length} updated`,
      c.deleted.length && `${c.deleted.length} deleted`,
    ].filter(Boolean);
    lines.push(`  ${table}: ${counts.join(", ")}`);
    show("+", c.inserted);
    for (const u of c.updated.slice(0, maxRows)) {
      const key = Object.entries(u.key).map(([k, v]) => `${k}=${serialize(v)}`).join(" ");
      const cols = u.changed.map((col) => `${col}: ${serialize(u.before[col])} → ${serialize(u.after[col])}`).join(", ");
      lines.push(`    ~ ${key}  ${truncate(cols)}`);
    }
    if (c.updated.length > maxRows) lines.push(`    ~ …and ${c.updated.length - maxRows} more`);
    show("-", c.deleted);
  }
  return lines.join("\n");
}

function truncate(s: string, max = 200) {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}



/** The `db` of an app without a database (`db: false`): resetting is a no-op, anything else explains. */
export function noDatabase(): Db {
  const off = () => {
    throw new Error("slicetest: the app has no database (db: false), so db.* isn't available. Configure `db` to use it.");
  };
  return new Proxy({} as Db, {
    get(_, prop) {
      if (prop === "reset" || prop === "close") return async () => {};
      if (prop === "changesSinceStart") return async () => ({});
      if (prop === "then") return undefined;
      // The real methods are async, so this rejects like they would.
      return async () => off();
    },
  });
}
