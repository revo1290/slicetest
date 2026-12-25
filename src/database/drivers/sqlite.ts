import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { LockWaitError, type Admin, type Driver, type Engine, type Row, type Table, type TableShape } from "./driver.js";
import { sleep } from "../../util/sleep.js";

/**
 * SQLite through Node's built-in `node:sqlite` (Node 22.5+): no server, no
 * container. A "server" is a directory, a database is a file in it, cloning a
 * template is `VACUUM INTO`. The app opens the same file; WAL mode lets it keep
 * its connection while slicetest reads and resets tables.
 *
 * URLs are `sqlite:///absolute/path` (the SQLAlchemy / dj-database-url form);
 * `{{db.path}}` is the plain file path for apps that want that.
 */

type Sqlite = typeof import("node:sqlite");
let loaded: Promise<Sqlite> | undefined;

/** `node:sqlite` warns that it's experimental on every import; that's noise in test output. */
function load() {
  return (loaded ??= (async () => {
    const emit = process.emitWarning;
    process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
      if (String(typeof warning === "string" ? warning : warning.message).includes("SQLite")) return;
      (emit as (...a: unknown[]) => void).call(process, warning, ...rest);
    }) as typeof process.emitWarning;
    try {
      return await import("node:sqlite");
    } catch {
      throw new Error(`slicetest: db.engine "sqlite" needs Node.js 22.5 or later (node:sqlite); this is ${process.versions.node}`);
    } finally {
      process.emitWarning = emit;
    }
  })());
}

/** `sqlite:///tmp/a.db` → `/tmp/a.db`; `sqlite:///C:/x/a.db` → `C:/x/a.db`. Plain paths pass through. */
export function sqlitePath(url: string) {
  if (!url.startsWith("sqlite:")) return url;
  const p = decodeURIComponent(url.replace(/^sqlite:(\/\/)?/, "").replace(/[?#].*$/, "")).replace(/^\/\/+/, "/");
  return /^\/[a-zA-Z]:[\\/]/.test(p) ? p.slice(1) : p;
}

export function sqliteUrl(file: string) {
  const p = path.resolve(file).replace(/\\/g, "/");
  // Not `sqlite:///tmp/a.db`: SQLAlchemy and dj-database-url read three slashes as the relative path tmp/a.db.
  return `sqlite:///${p}`;
}

/** Values node:sqlite can't bind are stored the way an app would store them. */
/** The parenthesised bodies of every CHECK in a CREATE TABLE statement. */
function checkBodies(sql: string) {
  const bodies: string[] = [];
  for (const m of sql.matchAll(/\bcheck\s*\(/gi)) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    for (; i < sql.length && depth > 0; i++) {
      if (sql[i] === "'") i = sql.indexOf("'", i + 1);
      else if (sql[i] === "(") depth++;
      else if (sql[i] === ")") depth--;
      if (i < 0) return bodies;
    }
    bodies.push(sql.slice(start, i - 1));
  }
  return bodies;
}

function bind(v: unknown) {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v instanceof Date) return v.toISOString();
  if (v !== null && typeof v === "object" && !(v instanceof Uint8Array)) return JSON.stringify(v);
  return v === undefined ? null : v;
}

const BUSY_TIMEOUT = 5000;

async function openDb(file: string) {
  const { DatabaseSync } = await load();
  const db = new DatabaseSync(file);
  // The app may be writing; wait for its lock instead of failing with SQLITE_BUSY.
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT}`);
  // No fsync on commit: the database is thrown away, and with it a reset took up to 5.6 s on a Windows runner.
  db.exec("PRAGMA synchronous = OFF");
  return db;
}

/** Virtual tables that only read another index: they refuse DELETE and hold nothing of their own. */
const READ_ONLY_MODULE = /^CREATE VIRTUAL TABLE[\s\S]*?\bUSING\s+(fts5vocab|fts4aux|dbstat)\b/i;

/** How to empty a virtual table. One that indexes another table's content, or none, has no rows of its own to DELETE. */
function emptyVirtual(table: string, sql: string) {
  const content = /\bcontent\s*=\s*(''|""|[^\s,)]+)/i.exec(sql)?.[1];
  const fts5 = /\bUSING\s+fts5\b/i.test(sql);
  if (content === undefined || !(fts5 || /\bUSING\s+fts[34]\b/i.test(sql))) return `DELETE FROM ${table}`;
  const contentless = content === "''" || content === '""';
  // Contentless FTS3 and FTS4 take neither command.
  if (contentless && !fts5) return `DROP TABLE ${table}; ${sql}`;
  // Not delete-all for an index over another table: a kept table's rows would no longer be found.
  return `INSERT INTO ${table}(${table}) VALUES ('${contentless ? "delete-all" : "rebuild"}')`;
}

export class SqliteDriver implements Driver {
  private constructor(private readonly db: DatabaseSync) {}

  static async connect(url: string) {
    const db = await openDb(sqlitePath(url));
    // Read now, before the app starts: the first connection to open the -shm file truncates it, and on Windows
    // that failed (SQLITE_IOERR_TRUNCATE) when it was slicetest's first read right after app.restart killed the app.
    db.prepare("SELECT count(*) FROM sqlite_master").get();
    return new SqliteDriver(db);
  }

  async query<T extends Row = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
    const stmt = this.db.prepare(sql);
    const values = params.map(bind) as never[];
    // Rows come with a null prototype; plain objects compare and print as expected.
    return stmt.columns().length === 0 ? (stmt.run(...values), []) : (stmt.all(...values).map((r) => ({ ...r })) as T[]);
  }

  async readOnly<T extends Row = Row>(sql: string): Promise<T[]> {
    // `prepare` compiles the first statement only, so a following one never runs.
    this.db.exec("PRAGMA query_only = ON");
    try {
      return await this.query<T>(sql);
    } finally {
      this.db.exec("PRAGMA query_only = OFF");
    }
  }

  async queryAll(sqls: string[]): Promise<Row[][]> {
    return Promise.all(sqls.map((s) => this.query(s)));
  }

  async exec(script: string) {
    this.db.exec(script);
  }

  ident(name: string) {
    return name
      .split(".")
      .map((part) => this.column(part))
      .join(".");
  }

  column(name: string) {
    return `"${name.replace(/"/g, '""')}"`;
  }

  param(n: number) {
    return `?${n}`;
  }

  inList(column: string, values: unknown[], params: unknown[]) {
    if (values.length === 0) return "0";
    const start = params.length;
    params.push(...values);
    return `${this.ident(column)} IN (${values.map((_, i) => `?${start + i + 1}`).join(", ")})`;
  }

  /** SQLite has one schema per file (`main`), so `schemas` doesn't apply. */
  async listTables(_schemas: string[], keep: string[]): Promise<Table[]> {
    // table_list, not sqlite_master: that calls a full-text index's own tables ordinary ones, and emptying them corrupts it.
    const rows = await this.query<{ name: string; sql: string; key: string | null }>(
      `SELECT m.name AS name, m.sql AS sql,
              (SELECT group_concat(name, char(10)) FROM (SELECT name FROM pragma_table_info(m.name) WHERE pk > 0 ORDER BY pk)) AS key
         FROM sqlite_master m
         JOIN pragma_table_list l ON l.schema = 'main' AND l.name = m.name
        WHERE l.type IN ('table', 'virtual') AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
        ORDER BY 1`,
    );
    return rows
      .filter((r) => !READ_ONLY_MODULE.test(r.sql) && !keep.includes(r.name) && !keep.includes(`main.${r.name}`))
      .map((r) => ({ name: r.name, quoted: this.ident(r.name), key: r.key ? r.key.split("\n") : [] }));
  }

  /**
   * DELETE, then forget AUTOINCREMENT counters. Foreign keys are off for this connection only, and the triggers of
   * the tables that hold rows are dropped and made again in the same transaction, as TRUNCATE skips them elsewhere:
   * an AFTER DELETE trigger would write rows back, and one that raises would refuse the reset.
   */
  async truncate(tables: Table[], waitMs: number) {
    if (tables.length === 0) return;
    await this.bounded(waitMs, () => this.#empty(tables));
  }

  async bounded<T>(waitMs: number, fn: () => Promise<T>) {
    this.db.exec(`PRAGMA busy_timeout = ${Math.min(BUSY_TIMEOUT, Math.ceil(waitMs))}`);
    try {
      return await fn();
    } catch (e) {
      // A script that opened a transaction of its own still holds it.
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      // SQLITE_BUSY and its extended codes. SQLite doesn't say who holds the lock.
      if (((e as { errcode?: number }).errcode! & 0xff) !== 5) throw e;
      throw new LockWaitError([], e);
    } finally {
      this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT}`);
    }
  }

  async #empty(tables: Table[]) {
    const names = new Set(tables.map((t) => t.name));
    this.db.exec("PRAGMA foreign_keys = OFF");
    try {
      this.db.exec("BEGIN IMMEDIATE");
      const sequence = (await this.query("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'")).length > 0;
      const virtual = new Map(
        (await this.query<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%'"))
          .filter((v) => names.has(v.name))
          .map((v) => [v.name, v.sql]),
      );
      const filled = new Set(tables.filter((t) => !virtual.has(t.name) && this.db.prepare(`SELECT 1 FROM ${t.quoted} LIMIT 1`).get()).map((t) => t.name));
      // In creation order, so they are made again in the order they fire in.
      const triggers = (await this.query<{ name: string; table: string; sql: string }>("SELECT name, tbl_name AS \"table\", sql FROM sqlite_master WHERE type = 'trigger' ORDER BY rowid")).filter((t) => filled.has(t.table));
      for (const t of triggers) this.db.exec(`DROP TRIGGER ${this.column(t.name)}`);
      for (const t of tables) if (filled.has(t.name)) this.db.exec(`DELETE FROM ${t.quoted}`);
      // After the tables: an index over another table's content is rebuilt from what that table holds now.
      for (const [name, sql] of virtual) this.db.exec(emptyVirtual(this.column(name), sql));
      for (const t of triggers) this.db.exec(t.sql);
      if (sequence) this.db.exec(`DELETE FROM sqlite_sequence WHERE name IN (${[...names].map((n) => `'${n.replace(/'/g, "''")}'`).join(", ")})`);
      this.db.exec("COMMIT");
    } catch (e) {
      // Left open, the app couldn't write again. A trigger's RAISE(ROLLBACK) has ended it already.
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw e;
    } finally {
      this.db.exec("PRAGMA foreign_keys = ON");
    }
  }

  async insert(table: string, row: Row) {
    const cols = Object.keys(row);
    const sql =
      cols.length === 0
        ? `INSERT INTO ${this.ident(table)} DEFAULT VALUES RETURNING *`
        : `INSERT INTO ${this.ident(table)} (${cols.map((c) => this.column(c)).join(", ")}) VALUES (${cols.map((_, i) => `?${i + 1}`).join(", ")}) RETURNING *`;
    return this.query(sql, Object.values(row));
  }

  async writable(table: string) {
    const columns = await this.query<{ name: string }>("SELECT name FROM pragma_table_xinfo(?1) WHERE hidden = 0", [table]);
    return columns.map((c) => ({ name: c.name, json: false }));
  }

  async describe(table: string): Promise<TableShape> {
    const [master] = await this.query<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?1", [table]);
    if (!master) throw new Error(`slicetest: there is no table "${table}"`);
    const columns = await this.query<{ name: string; type: string; notnull: number; dflt_value: unknown; pk: number; hidden: number }>(
      "SELECT name, type, \"notnull\", dflt_value, pk, hidden FROM pragma_table_xinfo(?1) ORDER BY cid",
      [table],
    );
    const pk = columns.filter((c) => c.pk > 0);
    // An INTEGER PRIMARY KEY is the rowid: SQLite assigns it.
    const rowid = pk.length === 1 && pk[0]!.type.toUpperCase() === "INTEGER" ? pk[0]!.name : undefined;
    const keys = await this.query<{ id: number; table: string; from: string; to: string | null }>(
      'SELECT id, "table", "from", "to" FROM pragma_foreign_key_list(?1) ORDER BY id, seq',
      [table],
    );
    const foreignKeys = new Map<number, { columns: string[]; table: string; references: string[] }>();
    for (const k of keys) {
      const fk = foreignKeys.get(k.id) ?? { columns: [], table: k.table, references: [] };
      fk.columns.push(k.from);
      if (k.to !== null) fk.references.push(k.to);
      foreignKeys.set(k.id, fk);
    }
    return {
      columns: columns
        .filter((c) => c.hidden !== 1)
        .map((c) => ({
          name: c.name,
          type: c.type,
          nullable: c.notnull === 0 && c.pk === 0,
          hasDefault: c.dflt_value !== null || c.hidden > 1 || c.name === rowid,
          maxLength: Number(/\((\d+)\)/.exec(c.type)?.[1]) || undefined,
        })),
      foreignKeys: [...foreignKeys.values()],
      checks: checkBodies(master.sql),
    };
  }

  async close() {
    this.db.close();
  }
}

class SqliteAdmin implements Admin {
  constructor(private readonly dir: string) {}

  #file(name: string) {
    return path.join(this.dir, `${name}.db`);
  }

  async databases(prefix: string) {
    return (await readdir(this.dir)).filter((f) => f.endsWith(".db") && f.startsWith(prefix)).map((f) => f.slice(0, -3));
  }

  async create(name: string) {
    const db = await openDb(this.#file(name));
    // Persisted in the file: the app and slicetest can then read and write at the same time.
    db.exec("PRAGMA journal_mode = WAL");
    db.close();
  }

  async clone(template: string, name: string) {
    const db = await openDb(this.#file(template));
    try {
      db.prepare("VACUUM INTO ?").run(this.#file(name));
    } finally {
      db.close();
    }
    const copy = await openDb(this.#file(name));
    copy.exec("PRAGMA journal_mode = WAL");
    copy.close();
  }

  async drop(name: string) {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) await rm(this.#file(name) + suffix, { force: true });
  }

  /** A lock file, for runs sharing the directory (with `reuse`). */
  async withLock<T>(key: string, fn: () => Promise<T>) {
    const lock = path.join(this.dir, `${key}.lock`);
    const deadline = Date.now() + 120_000;
    for (;;) {
      try {
        await (await open(lock, "wx")).close();
        break;
      } catch (e) {
        if ((e as { code?: string }).code !== "EEXIST" || Date.now() > deadline) throw e;
        await sleep(100);
      }
    }
    try {
      return await fn();
    } finally {
      await rm(lock, { force: true });
    }
  }

  urlFor(name: string) {
    return sqliteUrl(this.#file(name));
  }

  async close() {}
}

export const sqliteEngine: Engine = {
  name: "sqlite",
  defaultImage: "",
  local: true,
  /** No container: a directory of database files, kept between runs with `reuse`. */
  async startContainer(_image, reuse) {
    await load();
    const dir = reuse ? path.join(os.tmpdir(), "slicetest-sqlite") : await mkdtemp(path.join(os.tmpdir(), "slicetest-sqlite-"));
    await mkdir(dir, { recursive: true });
    return { url: sqliteUrl(dir), stop: () => rm(dir, { recursive: true, force: true }) };
  },
  async admin(url) {
    const dir = sqlitePath(url);
    if (!existsSync(dir)) await mkdir(dir, { recursive: true });
    return new SqliteAdmin(dir);
  },
  driver: (url) => SqliteDriver.connect(url),
  atlasUrl: (url) => `sqlite://${sqlitePath(url)}`,
};
