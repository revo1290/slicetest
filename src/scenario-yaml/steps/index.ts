import { isMap } from "yaml";
import { kindsOf, STEP_KINDS, type Step, type StepKind } from "../step.js";
import { CALL, isMapping, type StepCheck, type StepRules } from "./check.js";
import * as calls from "./calls.js";
import { checkShared } from "./common.js";
import * as data from "./data.js";
import * as flow from "./flow.js";
import * as stubs from "./stubs.js";

const RULES: Record<StepKind, StepRules> = {
  stub: stubs.stub,
  request: calls.request,
  submit: calls.submit,
  insert: data.insert,
  sql: data.sql,
  db: data.db,
  received: stubs.received,
  grpc: calls.grpc,
  changes: data.changes,
  log: flow.log,
  checkpoint: flow.checkpoint,
  set: flow.set,
  order: stubs.order,
  snapshot: flow.snapshot,
  mail: flow.mail,
  make: data.make,
  chaos: stubs.chaos,
  use: flow.use,
};

export type Fail = (node: unknown, message: string) => never;

export function parseStep(node: unknown, fail: Fail, lineOf: (node: unknown) => number): Step {
  if (!isMap(node)) return fail(node, "a step must be a mapping, e.g. `- request: GET /health`");
  const raw = node.toJSON() as Record<string, unknown>;
  const kinds = kindsOf(raw);
  if (kinds.length !== 1) {
    fail(node, kinds.length === 0 ? `a step needs one of: ${STEP_KINDS.join(", ")}` : `a step can only be one of ${kinds.join(" / ")}`);
  }
  const kind = kinds[0]!;
  const rules = RULES[kind];
  const at = (key: string) => node.get(key, true) ?? node;
  const allowed = new Set<string>([kind, "name", ...rules.keys]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) fail(at(key), `unknown key "${key}" in a ${kind} step (allowed: ${[...allowed].join(", ")})`);
  }

  const check: StepCheck = {
    kind,
    raw,
    node,
    at,
    fail,
    keysOf(key, allowedKeys) {
      const v = raw[key];
      if (v === undefined) return;
      if (!isMapping(v)) fail(at(key), `\`${key}\` must be a mapping`);
      for (const k of Object.keys(v)) {
        if (!allowedKeys.includes(k)) fail(at(key), `unknown key "${k}" in ${key} (allowed: ${allowedKeys.join(", ")})`);
      }
    },
    call(key, pattern = CALL) {
      if (raw[key] !== undefined && !pattern.test(String(raw[key]))) fail(at(key), `\`${key}\` must look like "POST /path", got "${raw[key]}"`);
    },
    number(key) {
      if (raw[key] !== undefined && (typeof raw[key] !== "number" || (raw[key] as number) < 0)) fail(at(key), `\`${key}\` must be a non-negative number`);
    },
  };
  rules.before(check);
  checkShared(check);
  rules.after?.(check);
  return { ...raw, line: lineOf(node) } as unknown as Step;
}
