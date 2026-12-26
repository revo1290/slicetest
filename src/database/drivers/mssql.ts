import sql from "mssql";
import { holderLine, LockWaitError, type Admin, type Driver, type Engine, type ForeignKey, type Row, type Table, type TableShape } from "./driver.js";
import { loadContainers, startAgainAfterCrash, startWithLogs } from "../../environment/container-runtime.js";
import { mssqlDatabase } from "../connection.js";

/** A connection config from `sqlserver://user:password@host:port?database=name` (or `mssql://`). */
export function mssqlConfig(url: string): sql.config {
  const u = new URL(url);
  const flag = (name: string) => {
    const v = u.searchParams.get(name);
    return v === null ? undefined : /^(true|yes|1)$/i.test(v);
  };
  return {
    server: u.hostname.replace(/^\[|\]$/g, ""),
    port: Number(u.port || 1433),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: mssqlDatabase(u),
    // One connection, as the other drivers hold: session settings (SHOWPLAN, IDENTITY_INSERT, app locks) stay on it.
    pool: { max: 1, min: 0, idleTimeoutMillis: 600_000 },
    options: { encrypt: flag("encrypt") ?? false, trustServerCertificate: flag("trustServerCertificate") ?? true, useUTC: true },
    requestTimeout: 0,
  };
}

async function connect(url: string) {
  const pool = new sql.ConnectionPool(mssqlConfig(url));
  // Without a listener, a dropped connection would crash the worker; the next query reports it instead.
  pool.on("error", () => {});
  return pool.connect();
}

/**
 * Makes rows look like the Postgres driver's: BIGINT as numbers when they fit (tedious gives strings),
 * uniqueidentifier in lower case (tedious gives upper case; Postgres, .NET's Guid and Java's UUID print lower).
 */
function normalize(recordset: sql.IRecordSet<Row> | undefined): Row[] {
  if (!recordset) return [];
  const columns = Object.values(recordset.columns ?? {}) as { name: string; type: unknown }[];
  const bigints = columns.filter((c) => c.type === sql.BigInt).map((c) => c.name);
  const guids = columns.filter((c) => c.type === sql.UniqueIdentifier).map((c) => c.name);
  return recordset.map((row) => {
    const out: Row = { ...row };
    for (const c of bigints) {
      const v = out[c];
      if (typeof v === "string" && Number.isSafeInteger(Number(v))) out[c] = Number(v);
    }
    for (const c of guids) if (typeof out[c] === "string") out[c] = (out[c] as string).toLowerCase();
    return out;
  });
}

/** The mssql package throws a statement's last error ("See previous errors.") and leaves the reason in `precedingErrors`. */
async function withReasons<T>(result: Promise<T>): Promise<T> {
  try {
    return await result;
  } catch (e) {
    const { precedingErrors = [] } = e as { precedingErrors?: Error[] };
    const reasons = new Set(precedingErrors.map((p) => p.message).filter((m) => m && !(e as Error).message.includes(m)));
    for (const reason of reasons) (e as Error).message += `\n  ${reason}`;
    throw e;
  }
}

/** Bind `params` as @p1, @p2, …; integers past 32 bits as BIGINT, dates as DATETIME2, objects as JSON. */
function bind(request: sql.Request, params: unknown[]) {
  params.forEach((v, i) => {
    const name = `p${i + 1}`;
    if (typeof v === "number" && Number.isInteger(v) && (v > 2_147_483_647 || v < -2_147_483_648)) request.input(name, sql.BigInt, v);
    else if (typeof v === "bigint") request.input(name, sql.BigInt, v.toString());
    // Not mssql's default DATETIME: it rounds to 1/300 s. A legacy DATETIME column compared to it can miss a row.
    else if (v instanceof Date) request.input(name, sql.DateTime2, v);
    else if (v !== null && typeof v === "object" && !(v instanceof Date) && !Buffer.isBuffer(v)) request.input(name, sql.NVarChar(sql.MAX), JSON.stringify(v));
    else request.input(name, v);
  });
  return request;
}

/** `GO` on a line of its own ends a batch in sqlcmd, SSMS and EF Core's scripts; the server doesn't know it. */
export function batches(script: string): string[] {
  return script
    .split(/^[ \t]*GO[ \t]*(?:--[^\n]*)?$/gim)
    .map((b) => b.trim())
    .filter((b) => b && !/^(?:\s|--[^\n]*(?:\n|$))*$/.test(b));
}

/** `([status]='a' OR [status]='b')`, as SQL Server stores `status IN ('a', 'b')`, back in the IN form `db.make()` reads. */
export function checkAsIn(definition: string): string {
  const body = definition.trim().replace(/^\((.*)\)$/s, "$1");
  const parts = body.split(/\s+OR\s+/i).map((p) => /^\(?\[([^\]]+)\]\s*=\s*N?'((?:[^']|'')*)'\)?$/.exec(p.trim()));
  if (parts.length < 2 || parts.some((m) => !m) || new Set(parts.map((m) => m![1])).size !== 1) return definition;
  return `${parts[0]![1]} IN (${parts.map((m) => `'${m![2]}'`).join(", ")})`;
}

const quote = (name: string) => `[${name.replace(/]/g, "]]")}]`;

export class MssqlDriver implements Driver {
  #identity = new Map<string, Promise<{ columns: string[]; key: string[] }>>();

  private constructor(private readonly pool: sql.ConnectionPool) {}

  static async connect(url: string) {
    return new MssqlDriver(await connect(url));
  }

  async query<T extends Row = Row>(text: string, params: unknown[] = []): Promise<T[]> {
    const result = await withReasons(bind(this.pool.request(), params).query(text));
    return normalize(result.recordset) as T[];
  }

  /**
   * SQL Server has no read-only transaction: the statement is planned first with SHOWPLAN, which runs nothing,
   * and runs only if it is one SELECT; then in a transaction that is rolled back.
   */
  async readOnly<T extends Row = Row>(text: string): Promise<T[]> {
    // Pinned to one connection: if SHOWPLAN were lost with a reconnect, the next batch would run the statement.
    const tx = new sql.Transaction(this.pool);
    await tx.begin();
    try {
      await tx.request().batch("SET SHOWPLAN_XML ON");
      let plan: sql.IResult<Row>;
      try {
        plan = await withReasons(tx.request().batch(text));
      } finally {
        await tx.request().batch("SET SHOWPLAN_XML OFF");
      }
      const xml = plan.recordsets.map((rs) => String(Object.values((rs as Row[])[0] ?? {})[0] ?? "")).join("\n");
      const kinds = [...xml.matchAll(/<StmtSimple\b[^>]*\bStatementType="([^"]+)"/g)].map((m) => m[1]);
      // NEXT VALUE FOR plans as a SELECT, but a rollback doesn't give the number back.
      if (/FunctionName="GetSequenceNext"/.test(xml)) throw new Error("slicetest: only a statement that reads runs here; NEXT VALUE FOR takes a number from a sequence");
      if (kinds.length !== 1 || !(kinds[0] === "SELECT" || kinds[0] === "SELECT WITHOUT QUERY")) {
        throw new Error(`slicetest: only one statement that reads runs here; SQL Server plans this as ${kinds.join(", ") || "nothing it can run"}`);
      }
      const result = await withReasons(tx.request().query(text));
      return normalize(result.recordset) as T[];
    } finally {
      await tx.rollback().catch(() => {});
    }
  }

  async queryAll(sqls: string[]): Promise<Row[][]> {
    if (sqls.length === 0) return [];
    const result = await withReasons(this.pool.request().query(sqls.join(";\n")));
    const sets = result.recordsets as sql.IRecordSet<Row>[];
    return sqls.map((_, i) => normalize(sets[i]));
  }

  async exec(script: string) {
    for (const batch of batches(script)) await withReasons(this.pool.request().batch(batch));
  }

  ident(name: string) {
    return name
      .split(".")
      .map((part) => this.column(part))
      .join(".");
  }

  column(name: string) {
    return quote(name);
  }

  param(n: number) {
    return `@p${n}`;
  }

  inList(column: string, values: unknown[], params: unknown[]) {
    if (values.length === 0) return "1 = 0";
    const start = params.length;
    params.push(...values);
    return `${this.ident(column)} IN (${values.map((_, i) => `@p${start + i + 1}`).join(", ")})`;
  }

  limit(n: number) {
    return ` OFFSET 0 ROWS FETCH NEXT ${Math.trunc(n)} ROWS ONLY`;
  }

  /** Tables in the configured schemas; `public` stands for the login's default schema (dbo), as in other configs. */
  async listTables(schemas: string[], keep: string[]): Promise<Table[]> {
    const [{ current }] = (await this.query<{ current: string }>("SELECT SCHEMA_NAME() AS [current]")) as [{ current: string }];
    const names = [...new Set(schemas.map((s) => (s === "public" ? current : s)))];
    const params: unknown[] = [];
    const rows = await this.query<{ schema: string; name: string; key: string | null }>(
      `SELECT s.name AS [schema], t.name AS name,
              (SELECT STRING_AGG(c.name, CHAR(10)) WITHIN GROUP (ORDER BY ic.key_ordinal)
                 FROM sys.indexes i
                 JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
                 JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
                WHERE i.object_id = t.object_id AND i.is_primary_key = 1) AS [key]
         FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id
        -- A system-versioned table's history can't be written; emptying the table itself is what counts.
        WHERE t.is_ms_shipped = 0 AND t.temporal_type <> 1 AND ${this.inList("s.name", names, params)}
        ORDER BY 1, 2`,
      params,
    );
    return rows
      .filter((r) => !keep.includes(r.name) && !keep.includes(`${r.schema}.${r.name}`))
      .map((r) => ({
        name: r.schema === current ? r.name : `${r.schema}.${r.name}`,
        quoted: `${quote(r.schema)}.${quote(r.name)}`,
        key: r.key ? r.key.split("\n") : [],
      }));
  }

  /**
   * TRUNCATE refuses a table any foreign key references, so tables are emptied with DELETE, children first, and
   * identities whose values were used reseeded so the next row gets the seed again. Like Postgres's CASCADE,
   * tables referencing an emptied one are emptied too, even when kept. The app's triggers are switched off
   * meanwhile, as TRUNCATE skips them: an AFTER DELETE trigger would write rows back, an INSTEAD OF one keep them.
   */
  async truncate(tables: Table[], waitMs: number) {
    if (tables.length === 0) return;
    await this.bounded(waitMs, () => this.#empty(tables));
  }

  async bounded<T>(waitMs: number, fn: () => Promise<T>) {
    await this.pool.request().batch(`SET LOCK_TIMEOUT ${Math.ceil(waitMs)}`);
    try {
      return await fn();
    } catch (e) {
      // A script that opened a transaction of its own still holds it.
      await this.pool.request().batch("IF @@TRANCOUNT > 0 ROLLBACK").catch(() => {});
      if ((e as { number?: number }).number !== 1222) throw e;
      throw new LockWaitError(await this.#holders().catch(() => []), e);
    } finally {
      await this.pool.request().batch("SET LOCK_TIMEOUT -1");
    }
  }

  /** The other connections with a transaction open here. Needs VIEW SERVER STATE; without it none are named. */
  async #holders() {
    const rows = await this.query<{ seconds: number; statement: string | null }>(
      `SELECT DATEDIFF(SECOND, a.transaction_begin_time, SYSDATETIME()) AS seconds, q.text AS statement
         FROM sys.dm_tran_session_transactions t
         JOIN sys.dm_tran_active_transactions a ON a.transaction_id = t.transaction_id
         JOIN sys.dm_exec_sessions s ON s.session_id = t.session_id
         LEFT JOIN sys.dm_exec_connections c ON c.session_id = s.session_id
        OUTER APPLY sys.dm_exec_sql_text(c.most_recent_sql_handle) q
        WHERE s.session_id <> @@SPID AND s.database_id = DB_ID()`,
    );
    return rows.map((r) => holderLine(`a transaction open for ${r.seconds}s`, r.statement));
  }

  async #empty(tables: Table[]) {
    const [used, edges, triggers, ...filled] = await this.queryAll([
      `SELECT QUOTENAME(SCHEMA_NAME(t.schema_id)) + '.' + QUOTENAME(t.name) AS quoted,
              CAST(ic.seed_value AS bigint) - CAST(ic.increment_value AS bigint) AS reseed
         FROM sys.identity_columns ic JOIN sys.tables t ON t.object_id = ic.object_id
        WHERE ic.last_value IS NOT NULL AND CAST(ic.last_value AS bigint) <> CAST(ic.seed_value AS bigint) - CAST(ic.increment_value AS bigint)`,
      `SELECT QUOTENAME(SCHEMA_NAME(p.schema_id)) + '.' + QUOTENAME(p.name) AS parent,
              QUOTENAME(SCHEMA_NAME(c.schema_id)) + '.' + QUOTENAME(c.name) AS child,
              QUOTENAME(fk.name) AS fk, fk.is_not_trusted AS untrusted
         FROM sys.foreign_keys fk
         JOIN sys.tables p ON p.object_id = fk.referenced_object_id
         JOIN sys.tables c ON c.object_id = fk.parent_object_id
        WHERE fk.is_disabled = 0`,
      `SELECT QUOTENAME(SCHEMA_NAME(t.schema_id)) + '.' + QUOTENAME(t.name) AS parent,
              QUOTENAME(SCHEMA_NAME(t.schema_id)) + '.' + QUOTENAME(tr.name) AS name
         FROM sys.triggers tr JOIN sys.tables t ON t.object_id = tr.parent_id
        WHERE tr.is_disabled = 0`,
      // A locking read waits for another connection's uncommitted write, also with READ_COMMITTED_SNAPSHOT on.
      ...tables.map((t) => `SELECT TOP 1 1 AS x FROM ${t.quoted} WITH (READCOMMITTEDLOCK)`),
    ]);
    const reseed = new Map(used!.map((r) => [String(r.quoted), Number(r.reseed)]));
    const fks = edges!.map((e) => ({ parent: String(e.parent), child: String(e.child), name: String(e.fk), untrusted: e.untrusted === true }));
    const dirty = new Set(tables.filter((t, i) => filled[i]!.length > 0 || reseed.has(t.quoted)).map((t) => t.quoted));
    if (dirty.size === 0) return;
    for (const queue = [...dirty]; queue.length; ) {
      const parent = queue.pop()!;
      for (const fk of fks) if (fk.parent === parent && !dirty.has(fk.child)) (dirty.add(fk.child), queue.push(fk.child));
    }
    // Children before parents; what is left is a cycle, emptied with its foreign keys switched off.
    const order: string[] = [];
    const left = new Set(dirty);
    for (let progress = true; progress; ) {
      progress = false;
      for (const t of left) {
        if (fks.some((fk) => fk.parent === t && fk.child !== t && left.has(fk.child))) continue;
        order.push(t);
        left.delete(t);
        progress = true;
      }
    }
    const cycle = fks.filter((fk) => left.has(fk.parent) && left.has(fk.child) && fk.parent !== fk.child);
    const off = triggers!.map((t) => ({ parent: String(t.parent), name: String(t.name) })).filter((t) => dirty.has(t.parent));
    const statements = [
      ...off.map((t) => `DISABLE TRIGGER ${t.name} ON ${t.parent}`),
      ...cycle.map((fk) => `ALTER TABLE ${fk.child} NOCHECK CONSTRAINT ${fk.name}`),
      ...[...order, ...left].map((t) => `DELETE FROM ${t}`),
      // A key the schema left untrusted is switched back on unchecked, so it stays untrusted.
      ...cycle.map((fk) => `ALTER TABLE ${fk.child} ${fk.untrusted ? "" : "WITH CHECK "}CHECK CONSTRAINT ${fk.name}`),
      ...off.map((t) => `ENABLE TRIGGER ${t.name} ON ${t.parent}`),
      ...[...dirty].filter((t) => reseed.has(t)).map((t) => `DBCC CHECKIDENT ('${t.replace(/'/g, "''")}', RESEED, ${reseed.get(t)}) WITH NO_INFOMSGS`),
    ];
    try {
      await withReasons(this.pool.request().batch(`SET XACT_ABORT ON; BEGIN TRANSACTION; ${statements.join("; ")}; COMMIT`));
    } finally {
      // The pool's one connection also runs the test's own queries, which expect a statement error to end only that statement.
      await this.pool.request().batch("SET XACT_ABORT OFF");
    }
  }

  async writable(table: string) {
    // Not TYPE_ID('rowversion'): SQL Server knows that type as timestamp only, and answers NULL.
    const columns = await this.query<{ name: string }>(
      `SELECT name FROM sys.columns
        WHERE object_id = OBJECT_ID(@p1) AND is_computed = 0 AND generated_always_type = 0 AND system_type_id <> TYPE_ID('timestamp')`,
      [this.ident(table)],
    );
    return columns.map((c) => ({ name: c.name, json: false }));
  }

  /** OUTPUT INSERTED.* returns the stored row; a table with triggers refuses it, and is read back by its key. */
  async insert(table: string, row: Row) {
    const cols = Object.keys(row);
    const { columns: identity, key } = await this.#shape(table);
    const explicit = cols.some((c) => identity.includes(c));
    const target = this.ident(table);
    const values = (output: string) =>
      cols.length === 0 ? `INSERT INTO ${target}${output} DEFAULT VALUES` : `INSERT INTO ${target} (${cols.map((c) => this.column(c)).join(", ")})${output} VALUES (${cols.map((_, i) => `@p${i + 1}`).join(", ")})`;
    const run = async (text: string) => {
      if (!explicit) return withReasons(bind(this.pool.request(), Object.values(row)).query(text));
      try {
        return await withReasons(bind(this.pool.request(), Object.values(row)).query(`SET IDENTITY_INSERT ${target} ON; ${text}; SET IDENTITY_INSERT ${target} OFF`));
      } catch (e) {
        // Left on after an error, it would refuse the next explicit id in any other table of this session.
        await this.pool.request().batch(`SET IDENTITY_INSERT ${target} OFF`).catch(() => {});
        throw e;
      }
    };
    try {
      return normalize((await run(values(" OUTPUT INSERTED.*"))).recordset);
    } catch (e) {
      if ((e as { number?: number }).number !== 334) throw e;
    }
    const res = await run(`${values("")}; SELECT CAST(SCOPE_IDENTITY() AS bigint) AS id`);
    const insertId = res.recordset?.[0]?.id;
    const where: Row = {};
    for (const k of key) {
      if (k in row) where[k] = row[k];
      else if (key.length === 1 && insertId != null) where[k] = Number(insertId);
      else return [row];
    }
    if (key.length === 0) return [row];
    const conds = Object.keys(where).map((k, i) => `${this.column(k)} = @p${i + 1}`);
    return this.query(`SELECT * FROM ${target} WHERE ${conds.join(" AND ")}`, Object.values(where));
  }

  #shape(table: string) {
    let shape = this.#identity.get(table);
    if (!shape) {
      shape = (async () => {
        const [cols, keys] = await this.queryAll([
          `SELECT name FROM sys.identity_columns WHERE object_id = OBJECT_ID(N'${this.ident(table).replace(/'/g, "''")}')`,
          `SELECT c.name FROM sys.indexes i
             JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
             JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
            WHERE i.object_id = OBJECT_ID(N'${this.ident(table).replace(/'/g, "''")}') AND i.is_primary_key = 1 ORDER BY ic.key_ordinal`,
        ]);
        return { columns: cols!.map((r) => String(r.name)), key: keys!.map((r) => String(r.name)) };
      })();
      this.#identity.set(table, shape);
      shape.catch(() => this.#identity.delete(table));
    }
    return shape;
  }

  async describe(table: string): Promise<TableShape> {
    const id = `OBJECT_ID(@p1)`;
    const target = this.ident(table);
    const columns = await this.query<{ name: string; type: string; len: number; precision: number; scale: number; nullable: boolean; identity: boolean; computed: boolean; dflt: number }>(
      `SELECT c.name, TYPE_NAME(c.user_type_id) AS type, c.max_length AS len, c.precision, c.scale, c.is_nullable AS nullable,
              c.is_identity AS [identity], c.is_computed AS computed, c.default_object_id AS dflt
         FROM sys.columns c WHERE c.object_id = ${id} ORDER BY c.column_id`,
      [target],
    );
    if (columns.length === 0) throw new Error(`slicetest: there is no table "${table}"`);
    const [{ current }] = (await this.query<{ current: string }>("SELECT SCHEMA_NAME() AS [current]")) as [{ current: string }];
    const keys = await this.query<{ id: string; column: string; schema: string; table: string; ref: string }>(
      `SELECT fk.name AS id, pc.name AS [column], SCHEMA_NAME(rt.schema_id) AS [schema], rt.name AS [table], rc.name AS ref
         FROM sys.foreign_keys fk
         JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
         JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
         JOIN sys.tables rt ON rt.object_id = fkc.referenced_object_id
         JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
        WHERE fk.parent_object_id = ${id}
        ORDER BY fk.name, fkc.constraint_column_id`,
      [target],
    );
    const foreignKeys = new Map<string, ForeignKey>();
    for (const k of keys) {
      const fk = foreignKeys.get(k.id) ?? { columns: [], table: k.schema === current ? k.table : `${k.schema}.${k.table}`, references: [] };
      fk.columns.push(k.column);
      fk.references.push(k.ref);
      foreignKeys.set(k.id, fk);
    }
    const checks = await this.query<{ def: string }>(`SELECT definition AS def FROM sys.check_constraints WHERE parent_object_id = ${id}`, [target]);
    const unicode = (t: string) => /^n(var)?char$/i.test(t);
    return {
      columns: columns.map((c) => {
        const sized = /^(n?(var)?char|(var)?binary)$/i.test(c.type);
        const chars = c.len === -1 ? undefined : unicode(c.type) ? c.len / 2 : c.len;
        const type = sized ? `${c.type}(${chars ?? "max"})` : /^(decimal|numeric)$/i.test(c.type) ? `${c.type}(${c.precision},${c.scale})` : c.type;
        return {
          name: c.name,
          type,
          nullable: c.nullable,
          hasDefault: c.dflt !== 0 || c.identity || c.computed || /^(timestamp|rowversion)$/i.test(c.type),
          maxLength: sized && !/binary/i.test(c.type) ? chars : undefined,
        };
      }),
      foreignKeys: [...foreignKeys.values()],
      checks: checks.map((c) => checkAsIn(c.def)),
    };
  }

  async close() {
    await this.pool.close();
  }
}

function withDatabase(url: string, database: string) {
  const u = new URL(url);
  u.searchParams.set("database", database);
  return u.toString();
}

/** Joins a directory the server reports (`/var/opt/mssql/data/`, `C:\…\DATA\`) with a file name, in its own separator. */
function serverPath(dir: string, file: string) {
  const sep = dir.includes("\\") ? "\\" : "/";
  return `${dir.replace(/[\\/]+$/, "")}${sep}${file}`;
}

const literal = (s: string) => `N'${s.replace(/'/g, "''")}'`;

class MssqlAdmin implements Admin {
  constructor(
    private readonly pool: sql.ConnectionPool,
    private readonly url: string,
  ) {}

  async #query(text: string, params: unknown[] = []) {
    return normalize((await withReasons(bind(this.pool.request(), params).query(text))).recordset);
  }

  async databases(prefix: string) {
    return (await this.#query("SELECT name FROM sys.databases")).map((r) => String(r.name)).filter((n) => n.startsWith(prefix));
  }

  async create(name: string) {
    await withReasons(this.pool.request().batch(`CREATE DATABASE ${quote(name)}`));
  }

  async #paths() {
    const [p] = await this.#query(
      "SELECT CAST(SERVERPROPERTY('InstanceDefaultBackupPath') AS nvarchar(400)) AS [backup], CAST(SERVERPROPERTY('InstanceDefaultDataPath') AS nvarchar(400)) AS [data], CAST(SERVERPROPERTY('InstanceDefaultLogPath') AS nvarchar(400)) AS [log]",
    );
    return { backup: String(p!.backup), data: String(p!.data), log: String(p!.log) };
  }

  /**
   * No template databases and no copy of one outside Azure SQL: the template is backed up once (on the server's
   * disk, in its default backup directory) and each copy restored from that file. Measured at about 0.3 s per copy.
   */
  async clone(template: string, name: string) {
    const paths = await this.#paths();
    const file = serverPath(paths.backup, `${template}.bak`);
    await this.withLock(`slicetest_backup_${template}`, async () => {
      // Not finish date >= create_date alone: msdb cuts its dates to the second, so a backup from the template's first
      // second looked older and was written again, which fails while another worker restores from the file.
      const [done] = await this.#query(
        `SELECT TOP 1 1 AS x FROM msdb.dbo.backupset b JOIN msdb.dbo.backupmediafamily m ON m.media_set_id = b.media_set_id
          WHERE b.database_name = @p1 AND m.physical_device_name = @p2 AND b.backup_finish_date >= (SELECT DATEADD(ms, -DATEPART(ms, create_date), create_date) FROM sys.databases WHERE name = @p1)`,
        [template, file],
      );
      if (!done) await withReasons(this.pool.request().batch(`BACKUP DATABASE ${quote(template)} TO DISK = ${literal(file)} WITH INIT, COPY_ONLY`));
    });
    const files = await this.#query(`RESTORE FILELISTONLY FROM DISK = ${literal(file)}`);
    const moves = files.map((f, i) => {
      const log = f.Type === "L";
      return `MOVE ${literal(String(f.LogicalName))} TO ${literal(serverPath(log ? paths.log : paths.data, `${name}_${i}.${log ? "ldf" : i === 0 ? "mdf" : "ndf"}`))}`;
    });
    await withReasons(this.pool.request().batch(`RESTORE DATABASE ${quote(name)} FROM DISK = ${literal(file)} WITH ${moves.join(", ")}, RECOVERY`));
  }

  /** DROP DATABASE refuses a database in use: everyone using it is disconnected first. A template's backup goes too. */
  async drop(name: string) {
    await this.pool
      .request()
      .input("name", name)
      .batch(`IF DB_ID(@name) IS NOT NULL BEGIN ALTER DATABASE ${quote(name)} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${quote(name)} END`);
    const backups = await this.#query(
      "SELECT DISTINCT m.physical_device_name AS [file] FROM msdb.dbo.backupset b JOIN msdb.dbo.backupmediafamily m ON m.media_set_id = b.media_set_id WHERE b.database_name = @p1 AND m.physical_device_name LIKE '%.bak'",
      [name],
    );
    // sys.xp_delete_files is SQL Server 2019+; on an older server the file stays.
    for (const b of backups) await this.pool.request().batch(`EXEC master.sys.xp_delete_files ${literal(String(b.file))}`).catch(() => {});
    // Its history too: a template made again within the second would be taken for the one backed up.
    if (backups.length) await bind(this.pool.request(), [name]).query("EXEC msdb.dbo.sp_delete_database_backuphistory @database_name = @p1").catch(() => {});
  }

  async withLock<T>(key: string, fn: () => Promise<T>) {
    const resource = key.slice(0, 255);
    await bind(this.pool.request(), [resource]).query("EXEC sp_getapplock @Resource = @p1, @LockMode = 'Exclusive', @LockOwner = 'Session', @LockTimeout = -1");
    try {
      return await fn();
    } finally {
      await bind(this.pool.request(), [resource]).query("EXEC sp_releaseapplock @Resource = @p1, @LockOwner = 'Session'");
    }
  }

  urlFor(name: string) {
    return withDatabase(this.url, name);
  }

  async close() {
    await this.pool.close();
  }
}

export const mssqlEngine: Engine = {
  name: "mssql",
  defaultImage: "mcr.microsoft.com/mssql/server:2025-latest",
  async startContainer(image, reuse, extra) {
    if (!extra?.acceptEula) {
      throw new Error(
        "slicetest: SQL Server's container image starts only once its license is accepted. Read the Microsoft SQL Server EULA (https://go.microsoft.com/fwlink/?linkid=857698) and set db.acceptEula: true to accept it, or point db.url at a server you have",
      );
    }
    const { MSSQLServerContainer } = await loadContainers(() => import("@testcontainers/mssqlserver")).catch((e: Error) => {
      if (/^slicetest: Node\.js/.test(e.message)) throw e;
      throw new Error("slicetest: starting a SQL Server container needs the @testcontainers/mssqlserver package: npm i -D @testcontainers/mssqlserver (or set db.url)");
    });
    // SQL Server on Linux sometimes stops with a fatal error while it starts on a busy machine (errno 11 in SQLPAL);
    // a new container comes up. Other failures (license, timeout, a missing image) aren't tried again.
    const container = await startAgainAfterCrash(
      () => {
        const definition = new MSSQLServerContainer(image).acceptLicense().withPassword("Slicetest_Passw0rd");
        if (reuse) definition.withReuse();
        return startWithLogs(definition, `the SQL Server container (${image})`);
      },
      { attempts: 3, crashed: /has encountered a fatal error and cannot continue running/, note: (n) => process.stderr.write(`slicetest: the SQL Server container ${n}\n`) },
    );
    const url = `sqlserver://${container.getUsername()}:${encodeURIComponent(container.getPassword())}@${container.getHost()}:${container.getPort()}`;
    return { url, stop: () => container.stop() };
  },
  async admin(url) {
    return new MssqlAdmin(await connect(url), url);
  },
  driver: (url) => MssqlDriver.connect(url),
  // Atlas reads the same form; its SQL Server driver is part of Atlas Pro.
  atlasUrl: (url) => url.replace(/^mssql:/i, "sqlserver:"),
};
