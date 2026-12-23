import { isMap, isSeq, LineCounter, parseDocument, type Node } from "yaml";
import { parseStep } from "./steps/index.js";
import type { Step } from "./step.js";

/**
 * YAML scenarios: the same things a TypeScript scenario can do, written as
 * data so teams that don't use JavaScript can write them. This module parses
 * and validates a file (in the Vitest main process, where line numbers are
 * known); run.ts runs the result inside a worker.
 */

/** `json.items[0].id` or `json.items.0.id` */
export function lookup(obj: unknown, path: string): unknown {
  return path
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".")
    .filter(Boolean)
    .reduce<unknown>((cur, key) => (cur == null ? undefined : (cur as Record<string, unknown>)[key]), obj);
}

/** The title a row of `each` runs under: `{{field}}` from the row, `{{#}}` its index. */
export function scenarioTitle(name: string, row: Record<string, unknown>, index: number) {
  return name.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (m, key: string) => {
    if (key.trim() === "#") return String(index);
    const v = lookup(row, key);
    return v === undefined ? m : typeof v === "object" ? JSON.stringify(v) : String(v);
  });
}

export type {
  Step, GrpcStep, UseStep, StubStep, Conditions, RequestStep, SubmitStep, InsertStep, MakeStep, ChaosStep, SqlStep,
  DbStep, ReceivedStep, ChangeSpec, ChangesStep, LogStep, OrderStep, FilePart, SetStep, CheckpointStep, SnapshotStep, MailStep,
} from "./step.js";

export interface YamlFile {
  file: string;
  /** Absolute path, for CI annotations. */
  path?: string;
  /** Steps run at the start of every scenario in the file. */
  setup: Step[];
  /** Named step lists that `use:` steps run, with `with:` values for their `params`. */
  define: Record<string, { params: string[]; steps: Step[] }>;
  scenarios: YamlScenario[];
}

/** An environment variable that is set (not empty), or equals a value. */
export interface EnvCondition {
  env: string;
  equals?: string | number | boolean;
}

/** Whether `skipIf` / `runIf` leave a scenario out, under `env`. */
export function conditionSkips(sc: Pick<YamlScenario, "skipIf" | "runIf">, env: Record<string, string | undefined> = process.env) {
  const holds = ({ env: name, equals }: EnvCondition) => (equals === undefined ? !!env[name] : env[name] === String(equals));
  return (sc.skipIf !== undefined && holds(sc.skipIf)) || (sc.runIf !== undefined && !holds(sc.runIf));
}

export interface YamlScenario {
  name: string;
  line: number;
  each?: Record<string, unknown>[];
  skip?: boolean;
  only?: boolean;
  /** Skipped when this holds (`skipIf: { env: CI }`) / unless it holds (`runIf: { env: STRIPE_KEY }`). */
  skipIf?: EnvCondition;
  runIf?: EnvCondition;
  timeout?: number;
  /** Labels to select scenarios by (`npx slicetest --tag smoke`). */
  tags?: string[];
  steps: Step[];
}

const SCENARIO_KEYS = ["name", "steps", "each", "skip", "only", "skipIf", "runIf", "timeout", "tags"];

export class YamlScenarioError extends Error {}

export function parseScenarioFile(text: string, file: string): YamlFile {
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines, prettyErrors: true });
  const [syntax] = doc.errors;
  if (syntax) throw new YamlScenarioError(`${file}:${syntax.linePos?.[0]?.line ?? "?"}: ${syntax.message}`);

  const lineOf = (node: unknown) => (node && typeof node === "object" && "range" in node && (node as Node).range ? lines.linePos((node as Node).range![0]).line : 0);
  const fail = (node: unknown, msg: string): never => {
    throw new YamlScenarioError(`${file}:${lineOf(node)}: ${msg}`);
  };

  const checkCondition = (node: unknown, value: unknown, key: string) => {
    const shape = `\`${key}\` is a condition on an environment variable: { env: CI }, or { env: STAGE, equals: prod }`;
    if (!value || typeof value !== "object" || Array.isArray(value)) fail(node, shape);
    const cond = value as Record<string, unknown>;
    if (typeof cond.env !== "string" || !cond.env) fail(node, shape);
    for (const k of Object.keys(cond)) if (k !== "env" && k !== "equals") fail(node, `unknown key "${k}" in \`${key}\` (expected env, equals)`);
    if (cond.equals !== undefined && !["string", "number", "boolean"].includes(typeof cond.equals)) fail(node, shape);
  };

  const root = doc.contents;
  if (!isMap(root)) return fail(root, "expected a mapping with a `scenarios:` list");
  const top = doc.toJS() as Record<string, unknown>;
  const misplaced = "steps" in top ? ". A file holds a list of scenarios: `scenarios:`, then `- name:` with its `steps:` under it" : "";
  for (const key of Object.keys(top)) if (!["scenarios", "setup", "define"].includes(key)) fail(root, `unknown top-level key "${key}" (expected scenarios, setup, define)${misplaced}`);

  const stepsOf = (seqNode: unknown, what: string): Step[] => {
    if (!isSeq(seqNode)) return fail(seqNode, `${what} must be a list of steps`);
    return seqNode.items.map((item) => parseStep(item, fail, lineOf));
  };

  const scenariosNode = root.get("scenarios", true);
  if (!isSeq(scenariosNode) || scenariosNode.items.length === 0) return fail(scenariosNode ?? root, "`scenarios:` must be a non-empty list");
  const setupNode = root.get("setup", true);

  const define: YamlFile["define"] = {};
  const defineNode = root.get("define", true);
  if (defineNode !== undefined) {
    if (!isMap(defineNode)) return fail(defineNode, "`define:` maps names to step lists, e.g. `define: { login: [ ...steps ] }`");
    for (const pair of defineNode.items) {
      const name = String((pair.key as { value?: unknown })?.value ?? pair.key);
      const value = pair.value;
      if (isSeq(value)) {
        define[name] = { params: [], steps: stepsOf(value, `define "${name}"`) };
        continue;
      }
      if (!isMap(value)) return fail(value ?? pair.key, `define "${name}" must be a list of steps, or { params, steps }`);
      const raw = value.toJSON() as Record<string, unknown>;
      for (const k of Object.keys(raw)) if (k !== "params" && k !== "steps") fail(value, `unknown key "${k}" in define "${name}" (allowed: params, steps)`);
      if (raw.params !== undefined && !(Array.isArray(raw.params) && raw.params.every((p) => typeof p === "string" && p))) fail(value.get("params", true) ?? value, "`params` must be a list of names, e.g. [email, password]");
      define[name] = { params: (raw.params as string[] | undefined) ?? [], steps: stepsOf(value.get("steps", true), `define "${name}": steps`) };
    }
  }
  // `use:` must name a definition and give it exactly its params; definitions can't use themselves.
  const checkUses = (steps: Step[], chain: string[]) => {
    for (const step of steps) {
      if (!("use" in step)) continue;
      const def = define[step.use];
      const at = `${file}:${step.line}`;
      if (!def) throw new YamlScenarioError(`${at}: no definition "${step.use}" (defined: ${Object.keys(define).join(", ") || "none; add a top-level \`define:\`"})`);
      if (chain.includes(step.use)) throw new YamlScenarioError(`${at}: "${step.use}" uses itself (${[...chain, step.use].join(" → ")})`);
      const given = Object.keys(step.with ?? {});
      const missing = def.params.filter((p) => !given.includes(p));
      const extra = given.filter((g) => !def.params.includes(g));
      if (missing.length) throw new YamlScenarioError(`${at}: use ${step.use} needs \`with: { ${missing.join(", ")} }\``);
      if (extra.length) throw new YamlScenarioError(`${at}: "${extra.join('", "')}" ${extra.length > 1 ? "aren't params" : "isn't a param"} of ${step.use} (params: ${def.params.join(", ") || "none"})`);
      checkUses(def.steps, [...chain, step.use]);
    }
  };
  for (const [name, def] of Object.entries(define)) checkUses(def.steps, [name]);

  const parsed: YamlFile = {
    file,
    setup: setupNode ? stepsOf(setupNode, "setup") : [],
    define,
    scenarios: scenariosNode.items.map((node) => {
      if (!isMap(node)) return fail(node, "each scenario must be a mapping with `name` and `steps`");
      const raw = (node as { toJSON(): Record<string, unknown> }).toJSON();
      for (const key of Object.keys(raw)) if (!SCENARIO_KEYS.includes(key)) fail(node, `unknown scenario key "${key}" (expected ${SCENARIO_KEYS.join(", ")})`);
      if (typeof raw.name !== "string" || !raw.name) fail(node, "scenario needs a `name`");
      if (raw.each !== undefined && (!Array.isArray(raw.each) || raw.each.some((r) => !r || typeof r !== "object"))) {
        fail(node.get("each", true), "`each` must be a list of mappings");
      }
      if (raw.timeout !== undefined && typeof raw.timeout !== "number") fail(node, "`timeout` must be a number of milliseconds");
      if (raw.tags !== undefined && !(Array.isArray(raw.tags) && raw.tags.every((t) => typeof t === "string" && /^[^\s,!]+$/.test(t)))) {
        fail(node.get("tags", true), "`tags` must be a list of words without spaces, commas or `!`, e.g. [smoke, payments]");
      }
      for (const key of ["skipIf", "runIf"] as const) if (raw[key] !== undefined) checkCondition(node.get(key, true), raw[key], key);
      return {
        name: raw.name as string,
        line: lineOf(node),
        each: raw.each as Record<string, unknown>[] | undefined,
        skip: raw.skip === true,
        only: raw.only === true,
        skipIf: raw.skipIf as EnvCondition | undefined,
        runIf: raw.runIf as EnvCondition | undefined,
        timeout: raw.timeout as number | undefined,
        tags: raw.tags as string[] | undefined,
        steps: stepsOf(node.get("steps", true), `scenario "${raw.name}": steps`),
      };
    }),
  };
  checkUses(parsed.setup, []);
  for (const sc of parsed.scenarios) checkUses(sc.steps, []);
  return parsed;
}
