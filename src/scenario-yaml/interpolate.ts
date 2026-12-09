import { lookup } from "./parse.js";

export type Vars = Record<string, unknown>;

const WHOLE = /^\{\{\s*([^{}]+?)\s*\}\}$/;
const PART = /\{\{\s*([^{}]+?)\s*\}\}/g;

/**
 * Replace `{{name}}` in every string. A string that is only `{{name}}` takes
 * the variable's own type, so `id: "{{pollId}}"` stays a number.
 */
export function interpolate(value: unknown, vars: Vars): unknown {
  if (typeof value === "string") {
    const whole = WHOLE.exec(value);
    if (whole) return resolve(whole[1]!, vars);
    return value.replace(PART, (_, name: string) => {
      const v = resolve(name, vars);
      return typeof v === "object" ? JSON.stringify(v) : String(v);
    });
  }
  if (Array.isArray(value)) return value.map((v) => interpolate(v, vars));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolate(v, vars)]));
  }
  return value;
}

/** `{{$seq}}`: 1, 2, 3… within a scenario, so generated values are unique and the same on every run. */
let seq = 0;

export function resetSequence() {
  seq = 0;
}

const OFFSET = /^\$(now|today|timestamp|timestampMs)\s*(?:([+-])\s*(\d+)\s*(ms|s|m|h|d))?$/;
const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Built-in values: `$uuid`, `$seq`, `$now`, `$today`, `$timestamp`, `$timestampMs` (the last four with `+1d`, `-30m`, …). */
function builtin(name: string): unknown {
  if (name === "$uuid") return crypto.randomUUID();
  if (name === "$seq") return ++seq;
  const m = OFFSET.exec(name);
  if (!m) throw new Error(`unknown built-in {{${name}}} (available: $uuid, $seq, $now, $today, $timestamp, $timestampMs; the time ones take an offset such as $now+1d or $timestamp-30m)`);
  const t = Date.now() + (m[2] ? (m[2] === "-" ? -1 : 1) * Number(m[3]) * UNIT_MS[m[4]!]! : 0);
  switch (m[1]) {
    case "now":
      return new Date(t).toISOString();
    case "today":
      return new Date(t).toISOString().slice(0, 10);
    case "timestamp":
      return Math.floor(t / 1000);
    default:
      return t;
  }
}

function resolve(name: string, vars: Vars) {
  if (name.startsWith("$")) return builtin(name);
  const scope = name.split(".", 1)[0]!;
  if ((scope === "env" || scope === "envJson") && name.startsWith(`${scope}.`) && !Object.hasOwn(vars, scope)) {
    const key = name.slice(scope.length + 1);
    const v = process.env[key];
    if (v === undefined) throw new Error(`{{${name}}}: the environment variable ${key} isn't set`);
    if (scope === "env") return v;
    try {
      return JSON.parse(v) as unknown;
    } catch {
      throw new Error(`{{${name}}}: the environment variable ${key} must contain valid JSON`);
    }
  }
  const v = lookup(vars, name);
  if (v === undefined) {
    const known = Object.keys(vars).filter((k) => k !== "call");
    throw new Error(`unknown variable {{${name}}}. Defined so far: ${known.join(", ") || "(none)"}`);
  }
  return v;
}
