import { mapping, nonEmptyString, type StepRules } from "./check.js";

const CHANGE_KEYS = ["inserted", "updated", "deleted"];

export const insert: StepRules = {
  keys: ["rows", "capture"],
  before: nonEmptyString,
  after({ raw, at, fail }) {
    if (!raw.rows || typeof raw.rows !== "object") fail(at("rows"), "an insert step needs `rows` (a mapping or a list of mappings)");
  },
};

export const make: StepRules = {
  keys: ["rows", "count", "capture"],
  before: nonEmptyString,
  after({ raw, at, fail }) {
    if (raw.rows !== undefined && (!raw.rows || typeof raw.rows !== "object")) fail(at("rows"), "`rows` must be a mapping or a list of mappings");
    if (raw.count === undefined) return;
    if (!(Number.isInteger(raw.count) && (raw.count as number) >= 1)) fail(at("count"), "`count` must be a positive whole number");
    if (Array.isArray(raw.rows)) fail(at("count"), "use either `count` or a list of `rows`");
  },
};

export const sql: StepRules = { keys: ["params", "expect", "capture", "within"], before: nonEmptyString };

export const db: StepRules = { keys: ["where", "orderBy", "expect", "capture", "within"], before: nonEmptyString };

export const changes: StepRules = {
  keys: ["within", "ignore"],
  before(c) {
    const { raw, at, fail } = c;
    if (raw.ignore !== undefined && !(Array.isArray(raw.ignore) && raw.ignore.every((col) => typeof col === "string" && col))) fail(at("ignore"), "`ignore` must be a list of columns or tables, e.g. [updated_at, sessions.*]");
    const tables = mapping(c, at("changes"), raw.changes, "`changes:` must map table names to { inserted, updated, deleted }");
    for (const [table, expected] of Object.entries(tables)) {
      const spec = mapping(c, at("changes"), expected, `changes of "${table}" must be a mapping such as { inserted: 1 }`);
      for (const [k, v] of Object.entries(spec)) {
        if (!CHANGE_KEYS.includes(k)) fail(at("changes"), `unknown key "${k}" in changes of "${table}" (allowed: ${CHANGE_KEYS.join(", ")})`);
        if (!Array.isArray(v) && !(typeof v === "number" && v >= 0)) fail(at("changes"), `${table}.${k} must be a count or a list of rows`);
      }
    }
  },
};
