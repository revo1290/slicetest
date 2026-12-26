import type { Connection, FieldPacket, ResultSetHeader, TypeCastField } from "mysql2/promise";
import mysql from "mysql2/promise";
import { holderLine, LockWaitError, type Admin, type Driver, type Engine, type Row, type Table, type TableShape } from "./driver.js";
import { loadContainers, startWithLogs } from "../../environment/container-runtime.js";

/**
 * Makes rows look like the Postgres driver's, so the same scenarios pass on
 * both: BOOLEAN (`TINYINT(1)`) columns come back as booleans, BIGINT ids as
 * numbers when they fit, DATETIME as UTC.
 */
const options = {
  supportBigNumbers: true,
  bigNumberStrings: false,
  timezone: "Z",
  multipleStatements: true,
  typeCast(field: TypeCastField, next: () => unknown) {
    if (field.type === "TINY" && field.length === 1) {
      const v = field.string();
      return v === null ? null : v === "1";
    }
    return next();
  },
};

/**
 * mysql2 3.26 refuses `caching_sha2_password` over plain TCP unless the key is pinned or retrieval is allowed.
 * Not allowed for every URL: a remote server's key could be swapped on the way, so only this machine's.
 */
export function keyRetrievalFor(url: string): { allowPublicKeyRetrieval?: true } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return {};
  }
  const own = ["ssl", "allowPublicKeyRetrieval", "serverPublicKey"].some((k) => u.searchParams.has(k));
  const local = /^(localhost|\[::1\]|127(\.\d{1,3}){3})$/i.test(u.hostname);
  return local && !own ? { allowPublicKeyRetrieval: true } : {};
}

async function connect(url: string) {
  const conn = await mysql.createConnection({ uri: url, ...keyRetrievalFor(url), ...options });
  // Without a listener, a dropped connection would crash the worker; the next query reports it instead.
  conn.on("error", () => {});
  return conn;
}

function rowsOf(result: unknown): Row[] {
  return Array.isArray(result) ? (result as Row[]) : [];
}

/** MariaDB answers the MySQL protocol and calls itself that in `VERSION()` (`10.11.14-MariaDB-…`). */
export function isMariaDb(version: string) {
  return /mariadb/i.test(version);
}

export class MysqlDriver implements Driver {
  #keys = new Map<string, string[]>();

  /** For read-only statements: a connection of their own, so that only their locks are released after them. */
  #reader?: Promise<Connection>;
  #reading: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly conn: Connection,
    private readonly maria: boolean,
    private readonly url: string,
  ) {}

  static async connect(url: string) {
    const conn = await connect(url);
    try {
      const [rows] = await conn.query("SELECT VERSION() AS v");
      return new MysqlDriver(conn, isMariaDb(String(rowsOf(rows)[0]?.v ?? "")), url);
    } catch (e) {
      await conn.end().catch(() => {});
      throw e;
    }
  }

  async query<T extends Row = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
    const [rows] = await this.conn.query(sql, params);
    return rowsOf(rows) as T[];
  }

  readOnly<T extends Row = Row>(sql: string): Promise<T[]> {
    // One at a time: a second statement could run after the first's ROLLBACK, and write.
    const turn = this.#reading.then(() => this.#read<T>(sql));
    this.#reading = turn.catch(() => {});
    return turn;
  }

  async #read<T extends Row>(sql: string): Promise<T[]> {
    // The transaction stops neither: an executable comment can hide DDL, which commits it, and OUTFILE writes a file.
    if (/\/\*M?!|\b(outfile|dumpfile)\b/i.test(sql)) throw new Error("slicetest: executable comments (/*! … */), OUTFILE and DUMPFILE aren't run read-only");
    const reader = await (this.#reader ??= connect(this.url).then(
      (c) => c.once("end", () => (this.#reader = undefined)),
      (e) => {
        this.#reader = undefined;
        throw e;
      },
    ));
    await reader.query("START TRANSACTION READ ONLY");
    try {
      // A prepared statement is one statement; `query` runs several (multipleStatements).
      const [rows] = await reader.execute(sql);
      return rowsOf(rows) as T[];
    } finally {
      await reader.query("ROLLBACK");
      // GET_LOCK outlasts the rollback, and the app would find the lock taken. MariaDB has this since 10.5.
      await reader.query("SELECT RELEASE_ALL_LOCKS()").catch(() => {});
    }
  }

  async queryAll(sqls: string[]): Promise<Row[][]> {
    if (sqls.length === 0) return [];
    // With multipleStatements, several SELECTs come back as one array of result sets.
    const [results] = await this.conn.query(sqls.join(";\n"));
    return sqls.length === 1 ? [rowsOf(results)] : (results as unknown[]).map(rowsOf);
  }

  async exec(script: string) {
    await this.conn.query(script);
  }

  ident(name: string) {
    return name
      .split(".")
      .map((part) => this.column(part))
      .join(".");
  }

  column(name: string) {
    return `\`${name.replace(/`/g, "``")}\``;
  }

  param(_n: number) {
    return "?";
  }

  inList(column: string, values: unknown[], params: unknown[]) {
    if (values.length === 0) return "FALSE";
    params.push(...values);
    return `${this.ident(column)} IN (${values.map(() => "?").join(", ")})`;
  }

  /**
   * Base tables in the configured schemas. In MySQL a schema is a database;
   * `public` (the default) stands for the database the URL points at.
   */
  async listTables(schemas: string[], keep: string[]): Promise<Table[]> {
    const [{ current }] = (await this.query<{ current: string }>("SELECT DATABASE() AS current")) as [{ current: string }];
    const names = schemas.map((s) => (s === "public" ? current : s));
    const rows = await this.query<{ schema: string; name: string; key: string | null }>(
      `SELECT t.TABLE_SCHEMA AS \`schema\`, t.TABLE_NAME AS name,
              (SELECT GROUP_CONCAT(k.COLUMN_NAME ORDER BY k.ORDINAL_POSITION SEPARATOR '\\n')
                 FROM information_schema.KEY_COLUMN_USAGE k
                WHERE k.TABLE_SCHEMA = t.TABLE_SCHEMA AND k.TABLE_NAME = t.TABLE_NAME AND k.CONSTRAINT_NAME = 'PRIMARY') AS \`key\`
         FROM information_schema.TABLES t
        WHERE t.TABLE_TYPE = 'BASE TABLE' AND t.TABLE_SCHEMA IN (?)
        ORDER BY 1, 2`,
      [names],
    );
    return rows
      .map((r) => ({
        name: r.schema === current ? r.name : `${r.schema}.${r.name}`,
        quoted: `${this.ident(r.schema)}.${this.ident(r.name)}`,
        key: r.key ? r.key.split("\n") : [],
        bare: r.name,
      }))
      .filter((t) => !keep.includes(t.bare) && !keep.includes(t.name))
      .map(({ bare: _, ...t }) => t);
  }

  /**
   * TRUNCATE also restarts AUTO_INCREMENT, but it is DDL and costs a few
   * milliseconds per table, so only tables that have rows or a used counter are
   * truncated. Foreign key checks are off for this session only.
   */
  async truncate(tables: Table[], waitMs: number) {
    if (tables.length === 0) return;
    await this.bounded(waitMs, async () => {
      try {
        await this.#empty(tables);
      } catch (e) {
        // A TRUNCATE that failed left them off for the scenario's own queries.
        await this.conn.query("SET FOREIGN_KEY_CHECKS = 1");
        throw e;
      }
    });
  }

  async bounded<T>(waitMs: number, fn: () => Promise<T>) {
    // Whole seconds, rounded down, to give up before the scenario does. The server's own wait is a year.
    const seconds = Math.max(1, Math.floor(waitMs / 1000));
    await this.conn.query(`SET SESSION lock_wait_timeout = ${seconds}, innodb_lock_wait_timeout = ${seconds}`);
    try {
      return await fn();
    } catch (e) {
      // A script that opened a transaction of its own still holds it.
      await this.conn.query("ROLLBACK").catch(() => {});
      if ((e as { errno?: number }).errno !== 1205) throw e;
      throw new LockWaitError(await this.#holders().catch(() => []), e);
    } finally {
      await this.conn.query("SET SESSION lock_wait_timeout = DEFAULT, innodb_lock_wait_timeout = DEFAULT");
    }
  }

  /** The other connections with a transaction open here. Needs the PROCESS privilege; without it none are named. */
  async #holders() {
    const rows = await this.query<{ seconds: number; statement: string | null }>(
      `SELECT TIMESTAMPDIFF(SECOND, t.trx_started, NOW()) AS seconds, COALESCE(t.trx_query, s.SQL_TEXT) AS statement
         FROM information_schema.innodb_trx t
         JOIN information_schema.PROCESSLIST p ON p.ID = t.trx_mysql_thread_id
         LEFT JOIN performance_schema.threads h ON h.PROCESSLIST_ID = p.ID
         LEFT JOIN performance_schema.events_statements_current s ON s.THREAD_ID = h.THREAD_ID
        WHERE p.DB = DATABASE() AND p.ID <> CONNECTION_ID()`,
    );
    return rows.map((r) => holderLine(`a transaction open for ${r.seconds}s`, r.statement, { doubleQuoted: true }));
  }

  async #empty(tables: Table[]) {
    // MySQL 8 caches information_schema, so AUTO_INCREMENT can be a day old without this; MariaDB has no such variable.
    const fresh = this.maria ? [] : ["SET SESSION information_schema_stats_expiry = 0", "SELECT 1"];
    const [counters, ...filled] = (await this.queryAll([
      ...fresh,
      `SELECT CONCAT(TABLE_SCHEMA, '.', TABLE_NAME) AS t, AUTO_INCREMENT AS n FROM information_schema.TABLES WHERE AUTO_INCREMENT > 1`,
      // A locking read waits for another connection's uncommitted write; a plain one reads past it and skips the table.
      // Not performance_schema.data_locks: MariaDB ships it disabled.
      ...tables.map((t) => `SELECT 1 AS x FROM ${t.quoted} LIMIT 1 FOR UPDATE`),
    ])).slice(fresh.length);
    const used = new Set(counters!.map((r) => this.ident(String(r.t))));
    const dirty = tables.filter((t, i) => filled[i]!.length > 0 || used.has(t.quoted));
    if (dirty.length === 0) return;
    await this.conn.query(`SET FOREIGN_KEY_CHECKS = 0; ${dirty.map((t) => `TRUNCATE TABLE ${t.quoted}`).join("; ")}; SET FOREIGN_KEY_CHECKS = 1`);
  }

  /** MySQL has no RETURNING: insert, then read the row back by its primary key. */
  async insert(table: string, row: Row) {
    const cols = Object.keys(row);
    const sql =
      cols.length === 0
        ? `INSERT INTO ${this.ident(table)} () VALUES ()`
        : `INSERT INTO ${this.ident(table)} (${cols.map((c) => this.column(c)).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`;
    const [res] = (await this.conn.query(sql, Object.values(row))) as [ResultSetHeader, FieldPacket[]];
    const key = await this.#primaryKey(table);
    const where: Row = {};
    for (const k of key) {
      if (k in row) where[k] = row[k];
      else if (key.length === 1 && res.insertId) where[k] = res.insertId;
      else return [row];
    }
    if (key.length === 0) return [row];
    const conds = Object.keys(where).map((k) => `${this.column(k)} = ?`);
    return this.query(`SELECT * FROM ${this.ident(table)} WHERE ${conds.join(" AND ")}`, Object.values(where));
  }

  async writable(table: string) {
    const [schema, name] = table.includes(".") ? table.split(".", 2) : [null, table];
    // Not EXTRA: it says DEFAULT_GENERATED for a default that is an expression.
    const columns = await this.query<{ name: string; type: string }>(
      `SELECT COLUMN_NAME AS name, DATA_TYPE AS type FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ? AND COALESCE(GENERATION_EXPRESSION, '') = ''`,
      [schema, name],
    );
    // Not the type alone: MariaDB's JSON is a LONGTEXT with this check, and mysql2 parses it all the same.
    const [{ version }] = (await this.query<{ version: string }>("SELECT VERSION() AS version")) as [{ version: string }];
    const checks = isMariaDb(version)
      ? await this.query<{ clause: string }>("SELECT CHECK_CLAUSE AS clause FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ?", [schema, name])
      : [];
    const valid = new Set(checks.map((c) => c.clause.toLowerCase()));
    return columns.map((c) => ({ name: c.name, json: c.type === "json" || valid.has(`json_valid(${this.column(c.name)})`.toLowerCase()) }));
  }

  async describe(table: string): Promise<TableShape> {
    const [schema, name] = table.includes(".") ? table.split(".", 2) : [null, table];
    const columns = await this.query<{ name: string; type: string; nullable: string; dflt: unknown; extra: string; max: number | null }>(
      `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra,
              CHARACTER_MAXIMUM_LENGTH AS max
         FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ?
        ORDER BY ORDINAL_POSITION`,
      [schema, name],
    );
    if (columns.length === 0) throw new Error(`slicetest: there is no table "${table}"`);
    const keys = await this.query<{ id: string; column: string; schema: string; table: string; ref: string; current: string }>(
      `SELECT CONSTRAINT_NAME AS id, COLUMN_NAME AS \`column\`, REFERENCED_TABLE_SCHEMA AS \`schema\`,
              REFERENCED_TABLE_NAME AS \`table\`, REFERENCED_COLUMN_NAME AS ref, DATABASE() AS current
         FROM information_schema.KEY_COLUMN_USAGE
        WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL
        ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION`,
      [schema, name],
    );
    const foreignKeys = new Map<string, { columns: string[]; table: string; references: string[] }>();
    for (const k of keys) {
      const fk = foreignKeys.get(k.id) ?? { columns: [], table: k.schema === k.current ? k.table : `${k.schema}.${k.table}`, references: [] };
      fk.columns.push(k.column);
      fk.references.push(k.ref);
      foreignKeys.set(k.id, fk);
    }
    const checks = await this.query<{ def: string }>(
      `SELECT c.CHECK_CLAUSE AS def
         FROM information_schema.CHECK_CONSTRAINTS c
         JOIN information_schema.TABLE_CONSTRAINTS t ON t.CONSTRAINT_SCHEMA = c.CONSTRAINT_SCHEMA AND t.CONSTRAINT_NAME = c.CONSTRAINT_NAME
        WHERE t.TABLE_SCHEMA = COALESCE(?, DATABASE()) AND t.TABLE_NAME = ?`,
      [schema, name],
    );
    return {
      columns: columns.map((c) => ({
        name: c.name,
        type: c.type,
        nullable: c.nullable === "YES",
        hasDefault: c.dflt !== null || /auto_increment|generated/i.test(c.extra),
        maxLength: c.max === null ? undefined : Number(c.max),
        values: /^enum\(/i.test(c.type) ? [...c.type.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1]!.replace(/''/g, "'")) : undefined,
      })),
      foreignKeys: [...foreignKeys.values()],
      checks: checks.map((c) => c.def),
    };
  }

  async #primaryKey(table: string) {
    let key = this.#keys.get(table);
    if (!key) {
      const [schema, name] = table.includes(".") ? table.split(".", 2) : [null, table];
      const rows = await this.query<{ c: string }>(
        `SELECT COLUMN_NAME AS c FROM information_schema.KEY_COLUMN_USAGE
          WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ? AND CONSTRAINT_NAME = 'PRIMARY'
          ORDER BY ORDINAL_POSITION`,
        [schema, name],
      );
      key = rows.map((r) => r.c);
      this.#keys.set(table, key);
    }
    return key;
  }

  async close() {
    await (await this.#reader?.catch(() => undefined))?.end().catch(() => {});
    await this.conn.end();
  }
}

function withDatabase(url: string, database: string) {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

function quote(name: string) {
  return `\`${name.replace(/`/g, "``")}\``;
}

class MysqlAdmin implements Admin {
  constructor(
    private readonly conn: Connection,
    private readonly url: string,
  ) {}

  async databases(prefix: string) {
    const [rows] = await this.conn.query("SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA");
    return rowsOf(rows)
      .map((r) => String(r.name))
      .filter((n) => n.startsWith(prefix));
  }

  async create(name: string) {
    await this.conn.query(`CREATE DATABASE ${quote(name)}`);
  }

  /**
   * MySQL has no template databases: recreate each table from `SHOW CREATE
   * TABLE` (foreign keys included) and copy its rows, then views and triggers.
   * Stored routines and events are not copied.
   */
  async clone(template: string, name: string) {
    await this.create(name);
    const target = await connect(withDatabase(this.url, name));
    try {
      await target.query("SET FOREIGN_KEY_CHECKS = 0");
      const [tables] = await this.conn.query(
        "SELECT TABLE_NAME AS name, TABLE_TYPE AS type FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME",
        [template],
      );
      const list = rowsOf(tables) as { name: string; type: string }[];
      for (const t of list.filter((t) => t.type === "BASE TABLE")) {
        const [[create]] = (await this.conn.query(`SHOW CREATE TABLE ${quote(template)}.${quote(t.name)}`)) as [Row[], unknown];
        await target.query(String(create!["Create Table"]));
        const [cols] = await this.conn.query(
          "SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND EXTRA NOT LIKE '%GENERATED%' ORDER BY ORDINAL_POSITION",
          [template, t.name],
        );
        const names = rowsOf(cols).map((c) => quote(String(c.c))).join(", ");
        await target.query(`INSERT INTO ${quote(t.name)} (${names}) SELECT ${names} FROM ${quote(template)}.${quote(t.name)}`);
      }
      // Views may depend on each other; retry the ones that fail until no progress is made.
      let views = list.filter((t) => t.type === "VIEW");
      while (views.length > 0) {
        const failed: typeof views = [];
        let lastError: unknown;
        for (const v of views) {
          const [[create]] = (await this.conn.query(`SHOW CREATE VIEW ${quote(template)}.${quote(v.name)}`)) as [Row[], unknown];
          const sql = String(create!["Create View"]).split(`${quote(template)}.`).join("");
          await target.query(sql).catch((e) => {
            failed.push(v);
            lastError = e;
          });
        }
        if (failed.length === views.length) throw lastError;
        views = failed;
      }
      const [triggers] = await this.conn.query(`SHOW TRIGGERS FROM ${quote(template)}`);
      for (const trg of rowsOf(triggers)) {
        const [[create]] = (await this.conn.query(`SHOW CREATE TRIGGER ${quote(template)}.${quote(String(trg.Trigger))}`)) as [Row[], unknown];
        await target.query(String(create!["SQL Original Statement"]));
      }
    } catch (e) {
      await this.drop(name).catch(() => {});
      throw e;
    } finally {
      await target.end().catch(() => {});
    }
  }

  /** DROP DATABASE waits for open transactions, so disconnect everyone using it first. */
  async drop(name: string) {
    const [rows] = await this.conn.query("SELECT ID AS id FROM information_schema.PROCESSLIST WHERE DB = ? AND ID <> CONNECTION_ID()", [name]);
    for (const r of rowsOf(rows)) await this.conn.query(`KILL ${Number(r.id)}`).catch(() => {});
    await this.conn.query(`DROP DATABASE IF EXISTS ${quote(name)}`);
  }

  async withLock<T>(key: string, fn: () => Promise<T>) {
    const lock = key.slice(0, 64);
    await this.conn.query("SELECT GET_LOCK(?, -1)", [lock]);
    try {
      return await fn();
    } finally {
      await this.conn.query("SELECT RELEASE_LOCK(?)", [lock]);
    }
  }

  urlFor(name: string) {
    return withDatabase(this.url, name);
  }

  async close() {
    await this.conn.end();
  }
}

export const mysqlEngine: Engine = {
  name: "mysql",
  defaultImage: "mysql:9.7",
  async startContainer(image, reuse) {
    const { MySqlContainer } = await loadContainers(() => import("@testcontainers/mysql")).catch((e: Error) => {
      // An old Node.js already has its own explanation; a missing package gets the install hint.
      if (/^slicetest: Node\.js/.test(e.message)) throw e;
      throw new Error("slicetest: starting a MySQL container needs the @testcontainers/mysql package: npm i -D @testcontainers/mysql (or set db.url)");
    });
    const definition = new MySqlContainer(image);
    if (reuse) definition.withReuse();
    const container = await startWithLogs(definition, `the MySQL container (${image})`);
    // Root, because slicetest creates and drops databases.
    return { url: container.getConnectionUri(true), stop: () => container.stop() };
  },
  async admin(url) {
    return new MysqlAdmin(await connect(url), url);
  },
  driver: (url) => MysqlDriver.connect(url),
  atlasUrl: (url) => url,
};
