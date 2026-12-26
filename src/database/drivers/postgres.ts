import { randomBytes } from "node:crypto";
import pg from "pg";
import { holderLine, LockWaitError, type Admin, type Driver, type Engine, type Row, type Scope, type Table, type TableShape } from "./driver.js";
import { loadContainers, startWithLogs } from "../../environment/container-runtime.js";

const INT8 = 20;

/** Starts the comment on a worker database that says what its sequences held after the migrations. */
const SEQUENCES = "slicetest sequences: ";

/** Whether any sequence is nobody's column: `RESTART IDENTITY` reaches all the others. */
const UNOWNED = `SELECT 1 FROM pg_sequence q WHERE NOT EXISTS (
  SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = q.seqrelid AND d.deptype IN ('a', 'i', 'e')) LIMIT 1`;

/** int8 columns (bigserial ids, count(*)) come back as numbers when they fit, instead of strings. */
const types = {
  getTypeParser(oid: number, format?: "text" | "binary") {
    if (oid === INT8 && format !== "binary") {
      return (v: string) => {
        const n = Number(v);
        return Number.isSafeInteger(n) ? n : v;
      };
    }
    return pg.types.getTypeParser(oid, format as "text");
  },
};

async function open(url: string) {
  const client = new pg.Client({ connectionString: url, types });
  // Without a listener, a dropped connection would crash the worker; the next query reports it instead.
  client.on("error", () => {});
  try {
    await client.connect();
  } catch (e) {
    await client.end().catch(() => {});
    throw e;
  }
  return client;
}

/** What the roles made for `database`'s read-only statements start with. */
const readerRoles = (database: string) => `${database.slice(0, 40)}_ro_`;

export class PostgresDriver implements Driver {
  private constructor(
    private readonly client: pg.Client,
    private readonly url: string,
  ) {}

  static async connect(url: string) {
    return new PostgresDriver(await open(url), url);
  }

  async query<T extends Row = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.client.query<T>(sql, params)).rows;
  }

  /** For read-only statements: a connection of their own, so that only their locks are released after them. */
  #reader?: Promise<{ client: pg.Client; restricted: boolean }>;
  #roles: string[] = [];
  #note?: string;
  #reading: Promise<unknown> = Promise.resolve();

  readOnly<T extends Row = Row>(sql: string): Promise<T[]> {
    // One at a time: a second statement could run after the first's ROLLBACK, outside any transaction.
    const turn = this.#reading.then(() => this.#read<T>(sql));
    this.#reading = turn.catch(() => {});
    return turn;
  }

  async #read<T extends Row>(sql: string): Promise<T[]> {
    const reader = await (this.#reader ??= this.#openReader().catch((e) => {
      this.#reader = undefined;
      throw e;
    }));
    // Passed on: a `search_path` of this user or session doesn't apply to the reader's.
    const [{ path } = { path: "" }] = await this.query<{ path: string }>("SELECT string_agg(quote_ident(s), ', ') AS path FROM unnest(current_schemas(false)) AS s");
    await reader.client.query("BEGIN TRANSACTION READ ONLY");
    try {
      await reader.client.query("SELECT set_config('search_path', $1, true)", [path ?? ""]);
      // The extended protocol takes one statement; the simple one would run "SELECT 1; COMMIT; DELETE …".
      return (await reader.client.query<T>({ text: sql, queryMode: "extended" } as pg.QueryConfig)).rows;
    } catch (e) {
      if (reader.restricted && (e as { code?: string }).code === "42501") (e as Error).message += "\n  read-only statements run as a role that may only read";
      throw e;
    } finally {
      // Advisory locks outlast the rollback, and the app would find them taken.
      await reader.client.query("ROLLBACK; SELECT pg_advisory_unlock_all()").catch(() => {});
    }
  }

  readOnlyNote() {
    return this.#note;
  }

  // Not `SET ROLE` on this user: one SELECT can set the role back and carry on with all it may do.
  async #openReader() {
    let client: pg.Client | undefined;
    let restricted = true;
    try {
      const login = await this.#createReaderRole();
      const u = new URL(this.url);
      // As parameters, which win over the authority: a socket URL has no host to put a user before.
      u.searchParams.set("user", login.role);
      u.searchParams.set("password", login.password);
      client = await open(u.toString());
    } catch (e) {
      restricted = false;
      this.#note = `slicetest: this ran as the database's own user, not as a role that may only read, so it could do what that user may besides writing (end connections, read server files): ${(e as Error).message}`;
      client = await open(this.url);
    }
    // A connection that dropped is replaced on the next statement.
    client.once("end", () => (this.#reader = undefined));
    return { client, restricted };
  }

  async #createReaderRole() {
    const [me] = await this.query<{ bypasses: boolean; secured: boolean; database: string }>(
      `SELECT rolsuper OR rolbypassrls AS bypasses, current_database() AS database,
              EXISTS (SELECT 1 FROM pg_class WHERE relrowsecurity) AS secured
         FROM pg_roles WHERE rolname = current_user`,
    );
    if (!me!.bypasses && me!.secured) throw new Error("tables have row level security, and another role would see fewer rows");
    const role = `${readerRoles(me!.database)}${randomBytes(4).toString("hex")}`;
    const password = randomBytes(24).toString("hex");
    // A run that is killed leaves the role behind: its password stops working after a day.
    const until = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    await this.client.query(`CREATE ROLE ${quote(role)} LOGIN PASSWORD '${password}' VALID UNTIL '${until}'${me!.bypasses ? " BYPASSRLS" : ""} IN ROLE pg_read_all_data`);
    this.#roles.push(role);
    return { role, password };
  }

  async queryAll(sqls: string[]): Promise<Row[][]> {
    if (sqls.length === 0) return [];
    // The simple query protocol runs several statements in one round trip.
    const res = (await this.client.query(sqls.join(";\n"))) as unknown as pg.QueryResult<Row> | pg.QueryResult<Row>[];
    return (Array.isArray(res) ? res : [res]).map((r) => r.rows);
  }

  async exec(script: string) {
    await this.client.query(script);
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
    return `$${n}`;
  }

  inList(column: string, values: unknown[], params: unknown[]) {
    params.push(values);
    return `${this.ident(column)} = ANY($${params.length})`;
  }

  /** Ordinary and partitioned tables, skipping partitions and tables owned by extensions (e.g. PostGIS's `spatial_ref_sys`). */
  async listTables(schemas: string[], keep: string[]): Promise<Table[]> {
    const rows = await this.query<{ schema: string; name: string; key: string[] | null }>(
      `SELECT n.nspname AS schema, c.relname AS name,
              (SELECT array_agg(a.attname::text ORDER BY k.ord)
                 FROM pg_index i
                 CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
                 JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
                WHERE i.indrelid = c.oid AND i.indisprimary) AS key
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p')
          AND NOT c.relispartition
          AND n.nspname = ANY($1)
          AND NOT (c.relname = ANY($2) OR n.nspname || '.' || c.relname = ANY($2))
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
             WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
        ORDER BY 1, 2`,
      [schemas, keep],
    );
    return rows.map((r) => ({
      name: r.schema === "public" ? r.name : `${r.schema}.${r.name}`,
      quoted: `${this.ident(r.schema)}.${this.ident(r.name)}`,
      key: r.key ?? [],
    }));
  }

  // Not kept in memory: a worker's database serves several test files, and only the first finds it as migrated.
  async rememberSequences() {
    await this.client.query(`DO $slicetest$
      DECLARE s record; value bigint; called boolean; saved jsonb := '[]';
      BEGIN
        IF (SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = current_database()) IS NOT NULL THEN RETURN; END IF;
        FOR s IN SELECT n.nspname, c.relname, c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE c.relkind = 'S' AND c.relpersistence <> 't' LOOP
          IF has_sequence_privilege(s.oid, 'SELECT') THEN
            EXECUTE format('SELECT last_value, is_called FROM %I.%I', s.nspname, s.relname) INTO value, called;
            saved := saved || jsonb_build_object('schema', s.nspname, 'name', s.relname, 'value', value, 'called', called);
          END IF;
        END LOOP;
        EXECUTE format('COMMENT ON DATABASE %I IS %L', current_database(), '${SEQUENCES}' || saved::text);
      END $slicetest$`);
  }

  /**
   * Sets back the sequences no column owns, which `RESTART IDENTITY` leaves: to what the migrations left, or
   * to their start when made since. Not one a table outside `emptied` takes a default from: its rows stay.
   */
  #rewind(emptied: Table[], { schemas, keep }: Scope) {
    const list = (values: string[]) => `ARRAY[${values.map((v) => this.client.escapeLiteral(v)).join(", ")}]::text[]`;
    const comment = "(SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = current_database())";
    return `SELECT setval(s.oid, COALESCE(saved.value, q.seqstart), COALESCE(saved.called, false))
      FROM pg_sequence q
      JOIN pg_class s ON s.oid = q.seqrelid
      JOIN pg_namespace n ON n.oid = s.relnamespace
      LEFT JOIN jsonb_to_recordset(CASE WHEN starts_with(${comment}, '${SEQUENCES}') THEN substr(${comment}, ${SEQUENCES.length + 1})::jsonb ELSE '[]' END)
        AS saved(schema text, name text, value bigint, called boolean) ON saved.schema = n.nspname AND saved.name = s.relname
     WHERE starts_with(${comment}, '${SEQUENCES}')
       AND n.nspname = ANY(${list(schemas)})
       AND NOT (s.relname = ANY(${list(keep)}) OR n.nspname || '.' || s.relname = ANY(${list(keep)}))
       AND CASE WHEN s.relkind <> 'S' THEN false ELSE has_sequence_privilege(s.oid, 'UPDATE') END
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = s.oid AND d.deptype IN ('a', 'i', 'e'))
       AND NOT EXISTS (
         SELECT 1 FROM pg_depend d
           JOIN pg_attrdef a ON a.oid = d.objid
           JOIN pg_class t ON t.oid = COALESCE(pg_partition_root(a.adrelid), a.adrelid)
           JOIN pg_namespace tn ON tn.oid = t.relnamespace
          WHERE d.classid = 'pg_attrdef'::regclass AND d.refclassid = 'pg_class'::regclass AND d.refobjid = s.oid
            AND NOT ('"' || replace(tn.nspname, '"', '""') || '"."' || replace(t.relname, '"', '""') || '"' = ANY(${list(emptied.map((t) => t.quoted))})))`;
  }

  /**
   * Only tables that hold rows, own a sequence that was used, or are being written by another session
   * (TRUNCATE then waits for that commit, as it would for every table). Emptying an empty table still
   * costs a new file each time: about 0.4 ms a table, most of a reset once there are hundreds.
   */
  async truncate(tables: Table[], waitMs: number, scope?: Scope) {
    if (tables.length === 0) return;
    try {
      // SET LOCAL lasts the implicit transaction of the string it is sent in: no round trip of its own, nothing to restore.
      await this.#empty(tables, `SET LOCAL lock_timeout = ${Math.ceil(waitMs)}`, scope);
    } catch (e) {
      if ((e as { code?: string }).code !== "55P03") throw e;
      throw new LockWaitError(await this.#holders().catch(() => []), e);
    }
  }

  async bounded<T>(waitMs: number, fn: () => Promise<T>) {
    await this.client.query(`SET lock_timeout = ${Math.ceil(waitMs)}`);
    try {
      return await fn();
    } catch (e) {
      // A script that opened a transaction of its own has left it aborted.
      await this.client.query("ROLLBACK").catch(() => {});
      if ((e as { code?: string }).code !== "55P03") throw e;
      throw new LockWaitError(await this.#holders().catch(() => []), e);
    } finally {
      await this.client.query("RESET lock_timeout");
    }
  }

  /** The other connections holding a lock on a table, sequence or materialized view here. */
  async #holders() {
    const rows = await this.query<{ tables: string; state: string | null; seconds: number | null; query: string | null }>(
      `SELECT string_agg(DISTINCT c.relname, ', ' ORDER BY c.relname) AS tables, a.state, a.query,
              floor(extract(epoch FROM clock_timestamp() - a.xact_start))::int AS seconds
         FROM pg_locks l
         JOIN pg_stat_activity a ON a.pid = l.pid
         JOIN pg_class c ON c.oid = l.relation
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE l.locktype = 'relation' AND l.granted AND l.pid <> pg_backend_pid()
          AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND c.relkind IN ('r', 'p', 'm', 'S') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        GROUP BY l.pid, a.state, a.query, a.xact_start`,
    );
    return rows.map((r) => holderLine(`${r.tables}: ${r.state ?? "active"}${r.seconds === null ? "" : ` for ${r.seconds}s`}`, r.query));
  }

  async #empty(tables: Table[], limit: string, scope?: Scope) {
    // One statement per table, not one UNION ALL: Postgres 19 took 350 ms to plan that for 500 tables.
    const [, unowned, touched, ...filled] = await this.queryAll([
      limit,
      UNOWNED,
      // Quoted as listTables quotes, not quote_ident(), which leaves plain names bare.
      `SELECT '"' || replace(n.nspname, '"', '""') || '"."' || replace(t.relname, '"', '""') || '"' AS quoted
         FROM pg_class s
         JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = s.oid AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
         JOIN pg_class t ON t.oid = d.refobjid
         JOIN pg_namespace n ON n.oid = t.relnamespace
        -- In the CASE: AND may run pg_sequence_last_value() first, and it fails on a relation that isn't a sequence.
        WHERE CASE WHEN s.relkind <> 'S' THEN false WHEN has_sequence_privilege(s.oid, 'SELECT,USAGE') THEN pg_sequence_last_value(s.oid) IS NOT NULL ELSE true END
       UNION
       SELECT '"' || replace(n.nspname, '"', '""') || '"."' || replace(t.relname, '"', '""') || '"'
         FROM pg_locks l
         -- A write straight into a partition locks the partition; only its root is in the list.
         JOIN pg_class t ON t.oid = COALESCE(pg_partition_root(l.relation), l.relation)
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE l.locktype = 'relation' AND l.pid <> pg_backend_pid()
          AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND l.mode IN ('RowExclusiveLock', 'ShareRowExclusiveLock', 'ExclusiveLock', 'AccessExclusiveLock')`,
      ...tables.map((t) => `SELECT 1 FROM ${t.quoted} LIMIT 1`),
    ]);
    // Asked first: planning the rewind alone costs about 2 ms of every reset, in schemas with nothing to rewind.
    if (scope && unowned!.length > 0) await this.client.query(`${limit}; ${this.#rewind(tables, scope)}`);
    const quoted = new Set(touched!.map((r) => String(r.quoted)));
    const dirty = tables.filter((t, i) => filled[i]!.length > 0 || quoted.has(t.quoted));
    if (dirty.length > 0) await this.client.query(`${limit}; TRUNCATE ${dirty.map((t) => t.quoted).join(", ")} RESTART IDENTITY CASCADE`);
  }

  async insert(table: string, row: Row, ownId = false) {
    const cols = Object.keys(row);
    const sql =
      cols.length === 0
        ? `INSERT INTO ${this.ident(table)} DEFAULT VALUES RETURNING *`
        : `INSERT INTO ${this.ident(table)} (${cols.map((c) => this.ident(c)).join(", ")})${ownId ? " OVERRIDING SYSTEM VALUE" : ""} VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *`;
    return this.query(sql, Object.values(row));
  }

  async writable(table: string) {
    return this.query<{ name: string; json: boolean }>(
      `SELECT attname AS name, atttypid IN ('json'::regtype, 'jsonb'::regtype) AS json
         FROM pg_attribute WHERE attrelid = to_regclass($1) AND attnum > 0 AND NOT attisdropped AND attgenerated = ''`,
      [this.ident(table)],
    );
  }

  /** Columns backed by a sequence, per table: looked up once, since most inserts don't give their ids. */
  #sequenced = new Map<string, { col: string; seq: string }[]>();

  async syncSequences(table: string, columns?: string[]) {
    const name = this.ident(table);
    let owned = this.#sequenced.get(name);
    if (!owned) {
      owned = await this.query<{ col: string; seq: string }>(
        `SELECT a.attname AS col, pg_get_serial_sequence($1, a.attname) AS seq
           FROM pg_attribute a
          WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped AND pg_get_serial_sequence($1, a.attname) IS NOT NULL`,
        [name],
      );
      this.#sequenced.set(name, owned);
    }
    // An empty table restarts at 1; otherwise the next value follows the largest id.
    for (const { col, seq } of owned) {
      if (columns && !columns.includes(col)) continue;
      await this.query(`SELECT setval($1, COALESCE(MAX(${this.column(col)}), 1), MAX(${this.column(col)}) IS NOT NULL) FROM ${name}`, [seq]);
    }
  }

  async describe(table: string): Promise<TableShape> {
    const [{ oid } = { oid: null }] = await this.query<{ oid: number | null }>("SELECT to_regclass($1)::oid AS oid", [this.ident(table)]);
    if (oid === null) throw new Error(`slicetest: there is no table "${table}"`);
    const columns = await this.query<{ name: string; type: string; nullable: boolean; has_default: boolean; max: number | null; values: string[] | null }>(
      `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable,
              (a.atthasdef OR a.attidentity <> '' OR a.attgenerated <> '') AS has_default,
              information_schema._pg_char_max_length(a.atttypid, a.atttypmod) AS max,
              (SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = a.atttypid) AS values
         FROM pg_attribute a
        WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum`,
      [oid],
    );
    const keys = await this.query<{ columns: string[]; schema: string; table: string; references: string[] }>(
      `SELECT (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(c.conkey) WITH ORDINALITY k(n, ord)
                JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n) AS columns,
              n.nspname AS schema, r.relname AS table,
              (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(c.confkey) WITH ORDINALITY k(n, ord)
                JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n) AS references
         FROM pg_constraint c
         JOIN pg_class r ON r.oid = c.confrelid
         JOIN pg_namespace n ON n.oid = r.relnamespace
        WHERE c.contype = 'f' AND c.conrelid = $1
        ORDER BY c.conname`,
      [oid],
    );
    const checks = await this.query<{ def: string }>("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE contype = 'c' AND conrelid = $1", [oid]);
    return {
      columns: columns.map((c) => ({ name: c.name, type: c.type, nullable: c.nullable, hasDefault: c.has_default, maxLength: c.max ?? undefined, values: c.values ?? undefined })),
      foreignKeys: keys.map((k) => ({ columns: k.columns, table: k.schema === "public" ? k.table : `${k.schema}.${k.table}`, references: k.references })),
      checks: checks.map((c) => c.def),
    };
  }

  async close() {
    const reader = await this.#reader?.catch(() => undefined);
    await reader?.client.end().catch(() => {});
    for (const role of this.#roles) await this.client.query(`DROP ROLE IF EXISTS ${quote(role)}`).catch(() => {});
    await this.client.end();
  }
}

export function withDatabase(url: string, database: string) {
  const u = new URL(url);
  u.pathname = `/${database}`;
  // Testcontainers says postgres://, which SQLAlchemy refuses; every client we know reads postgresql://.
  u.protocol = "postgresql:";
  return u.toString();
}

function quote(name: string) {
  return `"${name.replace(/"/g, '""')}"`;
}

class PostgresAdmin implements Admin {
  constructor(
    private readonly client: pg.Client,
    private readonly url: string,
  ) {}

  async databases(prefix: string) {
    const { rows } = await this.client.query<{ datname: string }>("SELECT datname FROM pg_database WHERE starts_with(datname, $1)", [prefix]);
    return rows.map((r) => r.datname);
  }

  async create(name: string) {
    await this.client.query(`CREATE DATABASE ${quote(name)}`);
  }

  async clone(template: string, name: string) {
    await this.client.query(`CREATE DATABASE ${quote(name)} TEMPLATE ${quote(template)}`);
  }

  async drop(name: string) {
    await this.client.query(`DROP DATABASE IF EXISTS ${quote(name)} WITH (FORCE)`);
    // Roles belong to the server, not the database: those of a run that was killed are still there.
    const { rows } = await this.client.query<{ rolname: string }>("SELECT rolname FROM pg_roles WHERE starts_with(rolname, $1)", [readerRoles(name)]);
    for (const { rolname } of rows) await this.client.query(`DROP ROLE IF EXISTS ${quote(rolname)}`).catch(() => {});
  }

  async withLock<T>(key: string, fn: () => Promise<T>) {
    await this.client.query("SELECT pg_advisory_lock(hashtext($1))", [key]);
    try {
      return await fn();
    } finally {
      await this.client.query("SELECT pg_advisory_unlock(hashtext($1))", [key]);
    }
  }

  urlFor(name: string) {
    return withDatabase(this.url, name);
  }

  async close() {
    await this.client.end();
  }
}

export const postgres: Engine = {
  name: "postgres",
  defaultImage: "postgres:19-alpine",
  async startContainer(image, reuse) {
    const { PostgreSqlContainer } = await loadContainers(() => import("@testcontainers/postgresql"));
    const definition = new PostgreSqlContainer(image);
    // A reused container is left running and found again by its configuration on the next run.
    if (reuse) definition.withReuse();
    const container = await startWithLogs(definition, `the PostgreSQL container (${image})`);
    return { url: container.getConnectionUri(), stop: () => container.stop() };
  },
  async admin(url) {
    const client = new pg.Client({ connectionString: url });
    client.on("error", () => {});
    await client.connect();
    return new PostgresAdmin(client, url);
  },
  driver: (url) => PostgresDriver.connect(url),
  atlasUrl(url) {
    const u = new URL(url);
    if (!u.searchParams.has("sslmode")) u.searchParams.set("sslmode", "disable");
    return u.toString();
  },
};
