import { waitBudget } from "../../environment/deadline.js";
import type { ScenarioContext } from "../../runner/runtime.js";
import type { MatchOptions } from "../../stubs/match.js";
import type { RecordedCall } from "../../stubs/stub.js";
import { interpolate, type Vars } from "../interpolate.js";
import { toMatchers } from "../matchers.js";
import { lookup } from "../parse.js";
import type { Conditions, Step, StepKind } from "../step.js";
import { sleep } from "../../util/sleep.js";

export interface RunContext {
  ctx: ScenarioContext;
  vars: Vars;
  base?: string;
}

export interface Action<S> {
  label(step: S): string;
  run(step: S, run: RunContext): Promise<void>;
  // The step waits for its own condition: its `within` is that wait, not a budget for retrying.
  waits?: true;
  every?(step: S): number;
}

export type StepOf<K extends StepKind> = Extract<Step, Record<K, unknown>>;

/** Run `fn` until it passes or `within` ms have passed, then rethrow its last error. */
export async function retry(wanted: number | undefined, fn: () => Promise<void>, every = 50) {
  if (!wanted) return fn();
  const { ms: within, note } = waitBudget(wanted);
  const deadline = Date.now() + within;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      if (Date.now() >= deadline) {
        if (e instanceof Error) e.message = `${e.message}\n(still failing after retrying for ${within}ms${note})`;
        throw e;
      }
      await sleep(every);
    }
  }
}

export function conditions(when: Conditions | undefined, vars: Vars): MatchOptions {
  if (!when) return {};
  return toMatchers(interpolate(when, vars)) as MatchOptions;
}

export function capture(spec: Record<string, string> | undefined, result: Record<string, unknown>, vars: Vars) {
  for (const [name, path] of Object.entries(spec ?? {})) {
    const value = lookup(result, path);
    if (value === undefined) {
      throw new Error(`capture "${name}": ${path} is undefined in ${JSON.stringify(result).slice(0, 300)}`);
    }
    vars[name] = value;
  }
}

export function callVars(call: RecordedCall) {
  return {
    method: call.method,
    path: call.path,
    params: call.params,
    query: Object.fromEntries(call.query),
    headers: call.headers,
    json: call.json,
    form: call.form,
    body: call.body,
    variables: call.graphql?.variables,
    metadata: call.grpc?.metadata,
  };
}

export function splitCall(s: string): [string, string] {
  const i = s.search(/\s/);
  return [s.slice(0, i).toUpperCase(), s.slice(i).trim()];
}
