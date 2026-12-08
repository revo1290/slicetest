/**
 * A config key that was given a new name. The old name keeps working, with a warning, for at least
 * one minor version (docs/stability.md, "Deprecation"); config.schema.json keeps it, marked deprecated.
 * Paths are dotted; `*` stands for every entry of a list or a map (`stubs.*.openapi`).
 */
export interface RenamedKey {
  from: string;
  to: string;
  /** The version that deprecated `from`. */
  since: string;
}

/** Nothing has been renamed yet. Add an entry here instead of removing a key. */
export const RENAMED_KEYS: readonly RenamedKey[] = [];

const warned = new Set<string>();

/** `renameKeys`, printing each warning on stderr once per process: a config is read more than once in a run. */
export function withCurrentKeys<T extends object>(opts: T, source: string, renames: readonly RenamedKey[] = RENAMED_KEYS): T {
  const { options, warnings } = renameKeys(opts, source, renames);
  for (const w of warnings) {
    if (warned.has(w)) continue;
    warned.add(w);
    process.stderr.write(`${w}\n`);
  }
  return options;
}

type Node = Record<string, unknown>;
const isNode = (v: unknown): v is Node => !!v && typeof v === "object" && !Array.isArray(v);

/** `opts` with every old key moved to its new name (a copy where something moved), and a warning for each. */
export function renameKeys<T extends object>(opts: T, source: string, renames: readonly RenamedKey[] = RENAMED_KEYS): { options: T; warnings: string[] } {
  const warnings: string[] = [];
  let options: unknown = opts;
  for (const r of renames) {
    const segments = r.from.split(".");
    const newKey = r.to.split(".").at(-1)!;
    options = move(options, segments, [], (parent, oldKey, shown) => {
      const where = shown.join(".");
      const target = where ? `${where}.${newKey}` : newKey;
      const old = where ? `${where}.${oldKey}` : oldKey;
      if (newKey in parent) throw new Error(`slicetest: invalid config: ${source} sets both ${old} and ${target}; ${old} is the old name (deprecated since ${r.since}), keep only ${target}`);
      warnings.push(`slicetest: ${source}: ${old} is deprecated since ${r.since}; rename it to ${target}. It still works until a later minor version removes it.`);
      const { [oldKey]: value, ...rest } = parent;
      return { ...rest, [newKey]: value };
    });
  }
  return { options: options as T, warnings };
}

/** Walks `segments` and replaces the parent of the last one when it holds that key; untouched branches are shared. */
function move(value: unknown, segments: string[], shown: string[], rename: (parent: Node, key: string, shown: string[]) => Node): unknown {
  const [head, ...rest] = segments as [string, ...string[]];
  if (head === "*") {
    // A list entry is shown by its `name` (`stubs.slack.spec`), as config errors name stubs.
    if (Array.isArray(value)) {
      const next = value.map((v, i) => move(v, rest, [...shown, isNode(v) && typeof v.name === "string" ? v.name : String(i)], rename));
      return next.some((v, i) => v !== value[i]) ? next : value;
    }
    if (!isNode(value)) return value;
    const next = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, move(v, rest, [...shown, k], rename)]));
    return Object.keys(value).some((k) => next[k] !== value[k]) ? next : value;
  }
  if (!isNode(value) || !(head in value)) return value;
  if (rest.length === 0) return rename(value, head, shown);
  const child = move(value[head], rest, [...shown, head], rename);
  return child === value[head] ? value : { ...value, [head]: child };
}
