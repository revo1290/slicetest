import { expect, inject, type RunnerTestCase } from "vitest";
import type { Runtime } from "../runner/runtime.js";
import { caughtSoFar, checkScenario, writeCheck, type Attempt } from "./check.js";

/** Kept on globalThis: with `app.scope: file` every test file loads its own copy of this module. */
const slot = globalThis as { __slicetestCaught?: Set<string> };

const TIMED_OUT = Symbol();

/** `body`, or TIMED_OUT when `ms` pass first; the body can't be stopped. */
async function within<T>(ms: number, body: Promise<T>): Promise<T | typeof TIMED_OUT> {
  if (!ms) return body;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => (timer = setTimeout(resolve, ms, TIMED_OUT)));
  try {
    return await Promise.race([body, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `--mutate`: runs the scenario, then again with one bug at a time. Vitest's own timeout is off for the
 * test, which lasts as long as all of the runs, so each run is timed here.
 */
export async function runMutated(opts: { runtime: Runtime; task: RunnerTestCase; file: string; timeout?: number; run: (timeout: number, rerun: boolean) => Promise<void>; passed: () => Promise<void> }) {
  const { runtime, task, file, run } = opts;
  const mutation = inject("slicetestMutation");
  const probe = runtime.probe;
  if (!mutation || !probe) throw new Error("slicetest: SLICETEST_MUTATE was set after the run had started; set it for the whole run");
  const timeout = opts.timeout ?? mutation.timeout;
  probe.watch();
  const started = performance.now();
  if ((await within(timeout, run(timeout, false))) === TIMED_OUT) throw new Error(`slicetest: the scenario timed out in ${timeout}ms (raise it with \`timeout:\` or --timeout)`);
  const took = performance.now() - started;
  const seen = probe.seen();
  await opts.passed();

  const scenario = { file, name: task.name };
  const real = [...(runtime.interceptor?.passedThrough ?? [])];
  if (real.length) {
    probe.off();
    await writeCheck(mutation.dir, { ...scenario, results: [], runs: 0, stopped: `the app calls real hosts (${real.join(", ")}), which every run would call again; stub them first` });
    return;
  }
  // A wait for something the bug prevents would otherwise last to the scenario's timeout, every time.
  const limit = Math.ceil(Math.max(took * 5, took + 1500));
  const waits = timeout ? Math.min(limit, timeout) : limit;
  const attempt = async (): Promise<Attempt> => {
    const state = expect.getState() as { snapshotState?: { clearTest?(id: string): void } };
    state.snapshotState?.clearTest?.(task.id);
    const errors = task.result?.errors?.length ?? 0;
    let outcome: Attempt = {};
    try {
      if ((await within(Math.max(timeout, waits), run(waits, true))) === TIMED_OUT) outcome = { error: new Error(`timed out in ${timeout}ms`), hung: true };
    } catch (error) {
      outcome = { error: error ?? new Error("the scenario threw nothing") };
    }
    // `expect.soft` doesn't throw: it marks the test failed, which this run's failures must not.
    const soft = task.result?.errors?.splice(errors) ?? [];
    if (task.result?.state === "fail") {
      task.result.state = "run";
      if (outcome.error === undefined) outcome = { error: soft[0] ?? new Error("the scenario failed") };
    }
    return outcome;
  };
  const known = (slot.__slicetestCaught ??= new Set());
  for (const id of await caughtSoFar(mutation.dir)) known.add(id);
  await writeCheck(mutation.dir, await checkScenario({ scenario, probe, seen, attempt, restart: () => runtime.restart("all"), known, redactor: runtime.redactor }));
  (expect.getState() as { snapshotState?: { clearTest?(id: string): void } }).snapshotState?.clearTest?.(task.id);
}
