/** Where a value sits in a JSON document; `null` stands for every element of a list. */
export type Path = readonly (string | null)[];

/** `another`: a different value of the same shape; `missing`: no such key; `shorter`: a list without its last entry. */
export type Change = "another" | "missing" | "shorter";

const DATE = /^(\d{4})-(\d\d)-(\d\d)(?=$|[T ]\d\d:\d\d)/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function plain(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && [Object.prototype, null].includes(Object.getPrototypeOf(v));
}

/**
 * A different value that still looks like `value`, so that a check of its type or format goes on passing
 * and only one of the value notices. Undefined when there is none to give (null, bytes, lists, objects).
 */
export function another(value: unknown): unknown {
  if (typeof value === "number") return value + 1;
  if (typeof value === "bigint") return value + 1n;
  if (typeof value === "boolean") return !value;
  if (value instanceof Date) return new Date(value.getTime() + 86_400_000);
  if (typeof value !== "string") return undefined;
  const date = DATE.exec(value);
  if (date) {
    const next = new Date(Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3]) + 1));
    return next.toISOString().slice(0, 10) + value.slice(10);
  }
  if (UUID.test(value)) return value.slice(0, -1) + ((Number.parseInt(value.at(-1)!, 16) + 1) % 16).toString(16);
  // The last letter or digit, not the first: `https://` and `sk_` prefixes are what formats look at.
  const last = [...value.matchAll(/[\p{L}\p{N}]/gu)].at(-1);
  if (!last) return `${value}x`;
  return value.slice(0, last.index) + successor(last[0]) + value.slice(last.index + last[0].length);
}

function successor(c: string) {
  if (/[0-8a-yA-Y]/.test(c)) return String.fromCharCode(c.charCodeAt(0) + 1);
  return c === "9" ? "0" : c === "z" ? "a" : c === "Z" ? "A" : "x";
}

/** Every value of a JSON document that isn't a list or object with something in it, by path. */
export function leaves(value: unknown, path: Path = [], out = new Map<string, { path: Path; values: unknown[] }>()) {
  if (Array.isArray(value) && value.length) for (const v of value) leaves(v, [...path, null], out);
  else if (plain(value) && Object.keys(value).length) for (const [k, v] of Object.entries(value)) leaves(v, [...path, k], out);
  else {
    const key = JSON.stringify(path);
    const leaf = out.get(key);
    if (leaf) leaf.values.push(value);
    else out.set(key, { path, values: [value] });
  }
  return out;
}

/** The lists of a JSON document that hold something, by path. */
export function lists(value: unknown, path: Path = [], out = new Map<string, { path: Path; lengths: number[] }>()) {
  if (Array.isArray(value)) {
    const key = JSON.stringify(path);
    if (value.length) out.set(key, { path, lengths: [...(out.get(key)?.lengths ?? []), value.length] });
    for (const v of value) lists(v, [...path, null], out);
  } else if (plain(value)) for (const [k, v] of Object.entries(value)) lists(v, [...path, k], out);
  return out;
}

/** A copy of `value` with what is at `path` changed; `changed` is false when nothing there could be. */
export function change(value: unknown, path: Path, how: Change): { value: unknown; changed: boolean } {
  let changed = false;
  const NOTHING = Symbol();
  const walk = (v: unknown, depth: number): unknown => {
    if (depth === path.length) {
      const next = how === "missing" ? NOTHING : how === "another" ? another(v) : Array.isArray(v) && v.length ? v.slice(0, -1) : undefined;
      if (next === undefined) return v;
      changed = true;
      return next;
    }
    const segment = path[depth]!;
    if (segment === null) return Array.isArray(v) ? v.map((x) => walk(x, depth + 1)).filter((x) => x !== NOTHING) : v;
    if (!plain(v) || !Object.hasOwn(v, segment)) return v;
    // fromEntries defines the keys, so `__proto__` stays a key.
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === segment ? walk(x, depth + 1) : x]).filter(([, x]) => x !== NOTHING));
  };
  const out = walk(value, 0);
  return { value: out === NOTHING ? undefined : out, changed };
}

/** `items[].name`, as it reads in a report. */
export function showPath(path: Path) {
  return path.reduce<string>((out, s) => (s === null ? `${out}[]` : /^[\p{L}_$][\p{L}\p{N}_$-]*$/u.test(s) ? `${out}${out ? "." : ""}${s}` : `${out}[${JSON.stringify(s)}]`), "");
}
