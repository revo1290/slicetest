/**
 * What `Db` needs from a database engine. Everything dialect-specific
 * (quoting, placeholders, catalog queries, how to empty tables) lives behind
 * this interface so the rest of slicetest stays engine-agnostic.
 */

export interface Row {
  [column: string]: unknown;
}

export interface Table {
  /** Display name: `name` in the default schema, else `schema.name`. */
  name: string;
  quoted: string;
  /** Primary-key columns, in order; empty when there is none. */
  key: string[];
}

export interface Column {
  name: string;
  /** The declared type as the engine reports it, e.g. `character varying(20)`, `int`, `TEXT`. */
  type: string;
  nullable: boolean;
  /** Has a default, is generated, an identity or auto-increment column: inserts may leave it out. */
  hasDefault: boolean;
  maxLength?: number;
  /** Labels of an enum type. */
  values?: string[];
}

export interface ForeignKey {
  columns: string[];
  /** Referenced table, named like `Table.name`. */
  table: string;
  /** Referenced columns; empty means the referenced table's primary key (SQLite). */
  references: string[];
}

/** A column a statement may write: not one the database computes. */
export interface WritableColumn {
  name: string;
  /** Holds JSON the driver parses when it reads the row, so it has to be written as text again. */
  json: boolean;
}

/** What `db.make()` needs to build a valid row. */
export interface TableShape {
  columns: Column[];
  foreignKeys: ForeignKey[];
  /** Bodies of CHECK constraints, as the engine prints them. */
  checks: string[];
}

/** A reset's wait for another connection's lock ran out. */
export class LockWaitError extends Error {
  /** `holders`: the connections that may hold it, one line each, as far as the server says. */
  constructor(
    readonly holders: string[],
    cause: unknown,
  ) {
    super("lock wait timed out", { cause });
  }
}

// An unterminated quote runs to the end: servers cut long statements inside a value too.
const LITERAL = /'(?:\\[\s\S]|''|[^'\\])*(?:'|$)|\$([A-Za-z_]\w*)?\$[\s\S]*?(?:\$\1\$|$)|(?<![\w"`.$])-?\d+(?:\.\d+)?\b/g;
/** MySQL also quotes strings with `"`, which elsewhere quotes names. */
const DOUBLE_QUOTED = /"(?:\\[\s\S]|""|[^"\\])*(?:"|$)/g;

/**
 * One line about a connection holding a lock, its statement cut short. The values in it are left out: it is printed
 * in CI logs, and no name says which of them is a password.
 */
export function holderLine(what: string, statement: unknown, { doubleQuoted = false } = {}) {
  let text = String(statement ?? "");
  if (doubleQuoted) text = text.replace(DOUBLE_QUOTED, "?");
  const sql = text.replace(LITERAL, "?").replace(/\s+/g, " ").trim();
  return sql ? `${what}, last statement: ${sql.length > 200 ? `${sql.slice(0, 197)}...` : sql}` : what;
}

export interface Driver {
  query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Run one statement, never more, in a transaction that can't write. */
  readOnly<T extends Row = Row>(sql: string): Promise<T[]>;
  /** Why `readOnly()` could not be held to reading alone, once it has run so. Postgres only. */
  readOnlyNote?(): string | undefined;
  /** Several parameterless SELECTs in one round trip. */
  queryAll(sqls: string[]): Promise<Row[][]>;
  /** Run a script of several statements, e.g. a seed file. */
  exec(script: string): Promise<void>;
  /** Quote an identifier; `schema.table` is split on the dot. */
  ident(name: string): string;
  /** Quote a single column name, dots and all. */
  column(name: string): string;
  /** Bind placeholder for the n-th (1-based) parameter. */
  param(n: number): string;
  /** What follows ORDER BY to return at most `n` rows; ` LIMIT n` when not given. */
  limit?(n: number): string;
  /** A `column IN (...)` condition for `values`, appending its parameters to `params`. */
  inList(column: string, values: unknown[], params: unknown[]): string;
  /** Data tables to reset, minus `keep` (bare or `schema.table`) and engine-owned tables. */
  listTables(schemas: string[], keep: string[]): Promise<Table[]>;
  /**
   * Empty `tables` and restart their id sequences, without dropping the app's connections. Waits at most about
   * `waitMs` for a lock another connection holds, then throws a `LockWaitError`. On Postgres, the other sequences
   * of `scope` are set back too.
   */
  truncate(tables: Table[], waitMs: number, scope?: Scope): Promise<void>;
  /** Keep what the sequences hold, the first time a database is connected to: before anything ran on it. Postgres only. */
  rememberSequences?(): Promise<void>;
  /** Run `fn`, whose statements wait for a lock at most about `waitMs`, then fail with a `LockWaitError`. */
  bounded<T>(waitMs: number, fn: () => Promise<T>): Promise<T>;
  /**
   * Insert one row and return it as stored (defaults and generated ids filled in). `ownId`: with the id it
   * has, also where only the database gives one (Postgres's GENERATED ALWAYS AS IDENTITY).
   */
  insert(table: string, row: Row, ownId?: boolean): Promise<Row[]>;
  writable(table: string): Promise<WritableColumn[]>;
  /**
   * Move `table`'s id sequences past the ids it holds, after rows were inserted with explicit ids
   * (only those of `columns`, when given). Only Postgres needs it: MySQL's AUTO_INCREMENT and
   * SQLite's rowid follow the largest id themselves.
   */
  syncSequences?(table: string, columns?: string[]): Promise<void>;
  /** Columns, foreign keys and checks of `table`. Throws when there is no such table. */
  describe(table: string): Promise<TableShape>;
  close(): Promise<void>;
}

/** What a reset covers: `db.schemas` and `db.keep`. */
export interface Scope {
  schemas: string[];
  keep: string[];
}

/** Server-level operations: the databases slicetest creates for templates and workers. */
export interface Admin {
  /** Names of databases starting with `prefix`. */
  databases(prefix: string): Promise<string[]>;
  create(name: string): Promise<void>;
  /** Create `name` as a copy of `template` (schema and data). */
  clone(template: string, name: string): Promise<void>;
  /** Drop `name`, disconnecting anyone still using it. */
  drop(name: string): Promise<void>;
  /** Run `fn` while holding a server-wide lock, so concurrent runs build a shared template once. */
  withLock<T>(key: string, fn: () => Promise<T>): Promise<T>;
  /** Connection URL for database `name` on this server. */
  urlFor(name: string): string;
  close(): Promise<void>;
}

export interface Engine {
  name: string;
  /** Container image used when no `db.url` is given. */
  defaultImage: string;
  /** Runs in-process (SQLite): no container runtime needed. */
  local?: boolean;
  startContainer(image: string, reuse: boolean, extra?: { acceptEula?: boolean }): Promise<{ url: string; stop(): Promise<unknown> }>;
  admin(url: string): Promise<Admin>;
  driver(url: string): Promise<Driver>;
  /** The URL to hand Atlas for database `url`. */
  atlasUrl(url: string): string;
}
