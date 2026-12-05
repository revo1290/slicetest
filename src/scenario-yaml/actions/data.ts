import { formatChanges } from "../../database/db.js";
import { interpolate } from "../interpolate.js";
import { check, expectRows } from "../matchers.js";
import type { ChangeSpec } from "../step.js";
import { capture, type Action, type StepOf } from "./shared.js";

export const insertAction: Action<StepOf<"insert">> = {
  label: (step) => `insert ${step.insert}`,
  async run(step, { ctx, vars, base }) {
    const rows = await ctx.db.insert(step.insert, interpolate(step.rows, vars) as Record<string, unknown>[]);
    capture(step.capture, { rows, row: rows[0] }, vars);
    return;
  },
};

export const makeAction: Action<StepOf<"make">> = {
  label: (step) => `make ${step.make}`,
  async run(step, { ctx, vars, base }) {
    const given = (interpolate(step.rows, vars) as Record<string, unknown> | Record<string, unknown>[] | undefined) ?? {};
    const rows = [];
    if (Array.isArray(given)) for (const r of given) rows.push(await ctx.db.make(step.make, r));
    else rows.push(...(await ctx.db.makeMany(step.make, step.count ?? 1, given)));
    capture(step.capture, { rows, row: rows[0] }, vars);
    return;
  },
};

export const sqlAction: Action<StepOf<"sql">> = {
  label: () => "sql",
  async run(step, { ctx, vars, base }) {
    const rows = await ctx.db.query(step.sql, (interpolate(step.params, vars) as unknown[]) ?? []);
    expectRows(step.expect, rows, vars);
    capture(step.capture, { rows, row: rows[0], count: rows.length }, vars);
    return;
  },
};

export const dbAction: Action<StepOf<"db">> = {
  label: (step) => `db ${step.db}`,
  async run(step, { ctx, vars, base }) {
    const rows = await ctx.db.rows(step.db, (interpolate(step.where, vars) as Record<string, unknown>) ?? {}, { orderBy: step.orderBy });
    expectRows(step.expect, rows, vars, step.db);
    capture(step.capture, { rows, row: rows[0], count: rows.length }, vars);
    return;
  },
};

export const changesAction: Action<StepOf<"changes">> = {
  label: () => "changes",
  async run(step, { ctx, vars, base }) {
    const actual = await ctx.db.changes({ ignore: step.ignore });
    const expected = interpolate(step.changes, vars) as Record<string, ChangeSpec>;
    const unexpected = Object.keys(actual).filter((t) => !(t in expected));
    if (unexpected.length) {
      throw new Error(`unexpected changes in ${unexpected.join(", ")}:\n${formatChanges(Object.fromEntries(unexpected.map((t) => [t, actual[t]!])))}`);
    }
    for (const [table, spec] of Object.entries(expected)) {
      const got = actual[table] ?? { inserted: [], updated: [], deleted: [] };
      for (const kind of ["inserted", "updated", "deleted"] as const) {
        const want = spec[kind];
        if (want === undefined) continue;
        const rows = kind === "updated" ? got.updated.map((u) => u.after) : got[kind];
        if (typeof want === "number") {
          if (rows.length !== want) throw new Error(`expected ${want} row(s) ${kind} in ${table}, got ${rows.length}\n${formatChanges({ [table]: got }) || "  (no changes)"}`);
        } else check(rows, want, vars, `${kind} rows of ${table}`);
      }
    }
    return;
  },
};
