import type { StepKind } from "../step.js";

export interface StepCheck {
  readonly kind: StepKind;
  readonly raw: Record<string, unknown>;
  readonly node: unknown;
  at(key: string): unknown;
  fail(node: unknown, message: string): never;
  keysOf(key: string, allowed: readonly string[]): void;
  call(key: string, pattern?: RegExp): void;
  number(key: string): void;
}

// `before`, the options kinds share, then `after`: a step with two mistakes is told about the
// same one first as it always was, and the tests pin that.
export interface StepRules {
  keys: readonly string[];
  before(c: StepCheck): void;
  after?(c: StepCheck): void;
}

export const isMapping = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

// Through `c.fail`: a `fail` destructured from the check doesn't narrow what follows.
export function mapping(c: StepCheck, node: unknown, value: unknown, message: string): Record<string, unknown> {
  if (!isMapping(value)) c.fail(node, message);
  return value;
}

export const CALL = /^([A-Za-z]+|\*)\s+(\/\S*)$/;
export const GRPC_METHOD = /^\/?[\w.]+\/\w+$/;
export const CONDITION_KEYS = ["query", "headers", "json", "form", "body", "variables", "metadata"];
export const GRPC_CONDITION_KEYS = ["json", "metadata"];
export const HTTP_CONDITION_KEYS = CONDITION_KEYS.filter((k) => k !== "metadata");

export function nonEmptyString({ raw, kind, at, fail }: StepCheck) {
  if (typeof raw[kind] !== "string" || !raw[kind]) fail(at(kind), `\`${kind}:\` must be a non-empty string`);
}

export const isNameMap = (v: unknown) => isMapping(v) && Object.values(v).every((x) => typeof x === "string" || typeof x === "number");

export const isGrpcStatusName = (s: unknown) => typeof s === "string" && (s.includes("{{") || /^[A-Z_]+$/i.test(s));
