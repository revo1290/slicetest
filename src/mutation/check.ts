import { randomUUID } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Redactor } from "../reporting/redact.js";
import { plan, type Fault, type Observation } from "./faults.js";
import type { Probe } from "./probe.js";
import type { Change } from "./values.js";

/** What a worker needs to know: where results go, and the timeout of scenarios that set none. */
export interface MutationRun {
  dir: string;
  timeout: number;
}

export interface FaultResult {
  fault: Fault;
  caught: boolean;
  /** A field that nothing misses even when it isn't there. */
  unmissed?: boolean;
}

/** What was tried on one scenario; a file each in `MutationRun.dir`. */
export interface ScenarioCheck {
  file: string;
  name: string;
  /** Epoch ms, for the report's order. */
  startedAt?: number;
  results: FaultResult[];
  /** Times the scenario ran again. */
  runs: number;
  /** Why none, or not all, of its bugs were tried. */
  stopped?: string;
}

/** One more run of the scenario: `error` when it failed, `hung` when it was given up on and may still be going. */
export interface Attempt {
  error?: unknown;
  hung?: boolean;
}

/** Past this, one scenario with a huge response would hold up the run. */
const MAX_FAULTS = 300;

/**
 * Runs a scenario that passed again and again, each time with one bug the suite hasn't caught yet.
 * `known` holds the ids of the caught ones, and gets those caught here.
 */
export async function checkScenario(opts: { scenario: { file: string; name: string }; probe: Probe; seen: Observation; attempt: () => Promise<Attempt>; restart: () => Promise<unknown>; known: Set<string>; redactor: Redactor }): Promise<ScenarioCheck> {
  const { probe, seen, attempt, restart, known, redactor } = opts;
  const check: ScenarioCheck = { ...opts.scenario, startedAt: Date.now(), results: [], runs: 0 };
  const run = async (fault?: Fault, how?: Change) => {
    probe.again(fault, how);
    check.runs++;
    return attempt();
  };
  try {
    const control = await run();
    if (control.error !== undefined) {
      check.stopped = `it failed when run a second time with nothing changed: ${firstLine(control.error)}`;
      if (control.hung) await restart();
      return check;
    }
    const all = plan(seen, probe.seen());
    const faults = all.filter((f) => !known.has(f.id));
    for (const [i, fault] of faults.entries()) {
      if (i === MAX_FAULTS) {
        check.stopped = `${faults.length - i} of its bugs weren't tried (at most ${MAX_FAULTS} per scenario)`;
        break;
      }
      const missing = fault.kind === "field" && fault.volatile;
      const first = await run(fault, missing ? "missing" : "another");
      let { hung } = first;
      let failed = first.error !== undefined;
      // Not applied: a constraint refused it, or the scenario went another way this time. Neither says anything.
      if (probe.applied) {
        const caught = failed;
        const result: FaultResult = { fault: shown(fault, redactor), caught };
        if (caught) known.add(fault.id);
        else if (missing) result.unmissed = true;
        else if (fault.kind === "field") {
          const second = await run(fault, "missing");
          result.unmissed = second.error === undefined;
          failed = second.error !== undefined;
          hung = second.hung;
        }
        check.results.push(result);
      }
      const left = faults.length - i - 1;
      if (hung) {
        await restart();
        if (left) check.stopped = `it hung with "${fault.id}", so ${left} of its bugs weren't tried`;
        break;
      }
      if (!failed) continue;
      // A run that failed halfway can leave the app's memory in a state the next run fails on, whatever its bug.
      let clean = await run();
      if (clean.error !== undefined && !clean.hung) {
        await restart();
        clean = await run();
      }
      if (clean.error !== undefined) {
        check.stopped = `it stopped passing after "${fault.id}", with the app restarted too, so ${left} of its bugs weren't tried: ${firstLine(clean.error)}`;
        break;
      }
    }
    return check;
  } finally {
    probe.off();
  }
}

/** Without the values the run's redactor hides, as the result is written to disk and printed. */
function shown(fault: Fault, redactor: Redactor): Fault {
  if (!("sample" in fault) || fault.sample === undefined) return fault;
  const { sample, ...rest } = fault;
  const names = "column" in fault ? [fault.column] : fault.path.filter((s) => s !== null);
  const name = names.at(-1) ?? "";
  const visible = redactor.row("table" in fault ? fault.table : undefined, { [name]: sample })[name] === sample;
  return (visible && !names.some((n) => redactor.enabled && redactor.key(n)) ? fault : rest) as Fault;
}

function firstLine(e: unknown) {
  // A YAML step's error starts with where it is; the line after it says what was wrong.
  const lines = (e instanceof Error ? e.message : String(e)).replace(/\x1b\[[0-9;]*m/g, "").split("\n").filter(Boolean);
  return lines.slice(0, 2).join(": ").slice(0, 300);
}

export async function writeCheck(dir: string, check: ScenarioCheck) {
  await writeFile(path.join(dir, `${process.pid}-${randomUUID()}.json`), JSON.stringify(check));
}

export async function readChecks(dir: string): Promise<ScenarioCheck[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".json"));
  return Promise.all(files.map(async (f) => JSON.parse(await readFile(path.join(dir, f), "utf8")) as ScenarioCheck));
}

/** The bugs scenarios of any worker have caught so far. A file another worker is still writing is left for later. */
export async function caughtSoFar(dir: string) {
  const caught = new Set<string>();
  for (const f of await readdir(dir).catch(() => [])) {
    try {
      const check = JSON.parse(await readFile(path.join(dir, f), "utf8")) as ScenarioCheck;
      for (const r of check.results) if (r.caught) caught.add(r.fault.id);
    } catch {}
  }
  return caught;
}
