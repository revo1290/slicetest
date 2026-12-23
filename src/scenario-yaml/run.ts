import { inject } from "vitest";
import { recordYamlFailure } from "../reporting/ci.js";
import { activeRedactor } from "../reporting/redact.js";
import "../runner/provided.js";
import "../assertions/matchers.js";
import type { ScenarioContext } from "../runner/runtime.js";
import { currentRuntime, scenario } from "../runner/scenario.js";
import path from "node:path";
import { actionFor } from "./actions/index.js";
import { retry } from "./actions/shared.js";
import { interpolate, resetSequence, type Vars } from "./interpolate.js";
import { conditionSkips, lookup, scenarioTitle, type Step, type YamlFile, type YamlScenario } from "./parse.js";

export { lookup, interpolate };
export { checkSubset, toMatchers } from "./matchers.js";

/** Registers the scenarios of one parsed YAML file. Called from the module the plugin generates for it. */
export function defineYamlScenarios(doc: YamlFile) {
  for (const sc of doc.scenarios) {
    const register = sc.skip || conditionSkips(sc) ? scenario.skip : sc.only ? scenario.only : scenario;
    const rows = sc.each ?? [undefined];
    rows.forEach((row, i) => {
      const title = row ? scenarioTitle(sc.name, row, i) : sc.name;
      register(title, (ctx) => {
        resetSequence();
        return runSteps(doc, sc, [...doc.setup, ...sc.steps], ctx, { ...row });
      }, { timeout: sc.timeout, tags: sc.tags });
    });
  }
}

async function runSteps(doc: YamlFile, sc: YamlScenario, steps: Step[], ctx: ScenarioContext, vars: Vars, trail: string[] = []) {
  for (const [i, step] of steps.entries()) {
    if ("use" in step) {
      // The definition sees the scenario's variables plus `with`; what it captures is kept afterwards.
      const args = (interpolate(step.with ?? {}, vars) as Vars) ?? {};
      const inner: Vars = { ...vars, ...args };
      await runSteps(doc, sc, doc.define[step.use]!.steps, ctx, inner, [...trail, `step ${i + 1}: use ${step.use}`]);
      for (const [k, v] of Object.entries(inner)) if (!(k in args)) vars[k] = v;
      continue;
    }
    const action = actionFor(step);
    try {
      // A step that waits by itself (log, mail) takes `within` as its timeout. Requests poll the
      // app (`every` ms, default 200): a job answered 202 until it's done.
      const run = () => retry(
        "within" in step && !action.waits ? step.within : undefined,
        () => action.run(step, { ctx, vars, base: doc.path ? path.dirname(doc.path) : undefined }),
        action.every?.(step) ?? 50,
      );
      const runtime = currentRuntime();
      if (runtime) await runtime.reportStep(() => step.name ?? action.label(step), step.line, run);
      else await run();
    } catch (e) {
      activeRedactor().error(e);
      const label = activeRedactor().text(step.name ?? action.label(step));
      const where = `${doc.file}:${step.line} (${sc.name}, ${[...trail, `step ${i + 1}: ${label}`].join(" → ")})`;
      const ciDir = inject("slicetestDb")?.ciDir;
      if (ciDir && doc.path && !currentRuntime()?.probe?.rerunning) {
        const message = activeRedactor().text((e instanceof Error ? e.message : String(e)).replace(/\x1b\[[0-9;]*m/g, ""));
        recordYamlFailure(ciDir, { file: doc.path, line: step.line, scenario: sc.name, step: [...trail, `step ${i + 1}: ${label}`].join(" → "), message });
      }
      if (e instanceof Error) {
        e.message = `${where}\n${e.message}`;
        throw e;
      }
      throw new Error(`${where}\n${String(e)}`);
    }
  }
}
