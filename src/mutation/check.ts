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
  let brokenBy: unknown;
  /**
   * How the scenario takes the bug. A failure counts only when the scenario passes without the bug right
   * after; else the app's memory may have failed it (a rate limit running out), and it is tried on a fresh app.
   */
  const judge = async (fault: Fault, how: Change): Promise<"passed" | "failed" | "hung" | "unapplied" | "broken"> => {
    for (let fresh = false; ; fresh = true) {
      const tried = await run(fault, how);
      // Not applied: a constraint refused it, or the scenario went another way this time. Neither says anything.
      const verdict = probe.applied ? (tried.error === undefined ? "passed" : "failed") : "unapplied";
      if (tried.hung) {
        await restart();
        return "hung";
      }
      if (tried.error === undefined) return verdict;
      const clean = await run();
      if (clean.error === undefined) return verdict;
      await restart();
      if (!clean.hung && !fresh) continue;
      const last = clean.hung ? clean : await run();
      if (last.error === undefined) return verdict;
      if (last !== clean && last.hung) await restart();
      brokenBy = last.error;
      return "broken";
    }
  };
  try {
    const control = await run();
    if (control.error !== undefined) {
      check.stopped = `it failed when run a second time with nothing changed: ${firstLine(control.error, redactor)}`;
      if (control.hung) await restart();
      return check;
    }
    const faults = plan(seen, probe.seen()).filter((f) => !known.has(f.id));
    for (const [i, fault] of faults.entries()) {
      if (i === MAX_FAULTS) {
        check.stopped = `${faults.length - i} of its bugs weren't tried (at most ${MAX_FAULTS} per scenario)`;
        break;
      }
      const missing = fault.kind === "field" && fault.volatile;
      let verdict = await judge(fault, missing ? "missing" : "another");
      let judged = 0;
      if (verdict === "passed" || verdict === "failed" || (verdict === "hung" && probe.applied)) {
        const result: FaultResult = { fault: shown(fault, redactor), caught: verdict !== "passed" };
        judged = 1;
        check.results.push(result);
        if (result.caught) known.add(fault.id);
        else if (missing) result.unmissed = true;
        else if (fault.kind === "field") {
          verdict = await judge(fault, "missing");
          result.unmissed = verdict === "passed";
        }
      }
      const left = faults.length - i - judged;
      if (verdict === "hung") {
        if (left) check.stopped = `it hung with "${redactor.text(fault.id)}", so ${left} of its bugs weren't tried`;
        break;
      }
      if (verdict === "broken") {
        check.stopped = `it stopped passing after "${redactor.text(fault.id)}", with the app restarted too, so ${left} of its bugs weren't judged: ${firstLine(brokenBy, redactor)}`;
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

function firstLine(e: unknown, redactor: Redactor) {
  // `expect.soft` leaves a plain object without a prototype, which String() throws on.
  const message = typeof e === "object" && e !== null && "message" in e ? String(e.message) : typeof e === "object" ? "it threw an object" : String(e);
  // A YAML step's error starts with where it is; the line after it says what was wrong.
  const lines = redactor.text(message.replace(/\x1b\[[0-9;]*m/g, "")).split("\n").filter(Boolean);
  return lines.slice(0, 2).join(": ").slice(0, 300);
}

export async function writeCheck(dir: string, check: ScenarioCheck) {
  await writeFile(path.join(dir, `${process.pid}-${randomUUID()}.json`), JSON.stringify(check));
}

export async function readChecks(dir: string): Promise<ScenarioCheck[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".json"));
  return Promise.all(files.map(async (f) => JSON.parse(await readFile(path.join(dir, f), "utf8")) as ScenarioCheck));
}

/** What the workers have caught so far: `ids`, from the result files in `read`. */
export interface Caught {
  ids: Set<string>;
  read: Set<string>;
}

/** Adds what scenarios of any worker have caught since. A file another worker is still writing is left for later. */
export async function updateCaught(dir: string, caught: Caught) {
  for (const f of await readdir(dir).catch(() => [])) {
    if (caught.read.has(f)) continue;
    try {
      const check = JSON.parse(await readFile(path.join(dir, f), "utf8")) as ScenarioCheck;
      for (const r of check.results) if (r.caught) caught.ids.add(r.fault.id);
      caught.read.add(f);
    } catch {}
  }
}
