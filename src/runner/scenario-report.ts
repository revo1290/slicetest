import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { observeDbChanges } from "../database/db.js";
import { appendSummary } from "../reporting/ci.js";
import { diagramPage, failureDiagram, sequenceDiagram } from "../reporting/diagram.js";
import { buildActivity, buildEvents, clip, recordMail, writeRecord, type ReportStep, type ScenarioRecord } from "../reporting/report.js";
import { diagnostics } from "./diagnostics.js";
import type { ScenarioView } from "./scenario-view.js";

export interface FinishedScenario {
  file: string;
  name: string;
  id: string;
  tags?: readonly string[];
  failed: boolean;
  startedAt: Date;
  t0: number;
  error?: string;
}

/** The current scenario as a Mermaid sequence diagram. */
export async function diagramOf(view: ScenarioView) {
  const changes = view.hasDatabase ? await view.db.changesSinceStart().catch(() => undefined) : undefined;
  return sequenceDiagram(view.http.requests, view.stubs.values(), changes, view.mailbox, view.grpc?.calls, (s) => view.redactor.text(s));
}

/**
 * After a scenario: its diagram goes to the `SLICETEST_DIAGRAMS` directory (one Markdown page
 * per test file) and, when it failed on GitHub Actions, to the job summary.
 */
export async function reportDiagram(view: ScenarioView, root: string, file: string, scenario: string, failed: boolean, env = process.env) {
  const dir = env.SLICETEST_DIAGRAMS;
  const summary = failed && env.GITHUB_STEP_SUMMARY;
  if (!dir && !summary) return;
  let diagram: string;
  try {
    diagram = await diagramOf(view);
  } catch {
    return;
  }
  const rel = path.relative(root, file).replace(/\\/g, "/");
  if (summary) await appendSummary(failureDiagram(rel, scenario, diagram), env);
  if (dir) {
    const out = path.resolve(root, dir, `${rel.replace(/^(\.\.\/)+/, "")}.md`);
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, diagramPage(out, rel, scenario, diagram, failed)).catch(() => {});
  }
}

/** The steps of the scenario in progress, and the record written when it ends, for the HTML report (`SLICETEST_REPORT`). */
export class ScenarioReport {
  #current?: { t0: number; steps: ReportStep[]; active: boolean };

  constructor(private readonly view: ScenarioView, private readonly root: string) {}

  /** `t0` is `performance.now()` when the scenario began. */
  begin(t0: number) {
    this.#current = process.env.SLICETEST_REPORT ? { t0, steps: [], active: false } : undefined;
  }

  async step<T>(label: () => string, line: number | undefined, run: () => Promise<T>): Promise<T> {
    const report = this.#current;
    if (!report || report.active || report.steps.length >= 250) return run();
    const { view } = this;
    report.active = true;
    const at = Math.max(0, Math.round(performance.now() - report.t0));
    const contract = view.contract.length;
    const step: ReportStep = { title: clip(view.redactor.text(label()), 500), at, end: at, ...(line === undefined ? {} : { line }) };
    report.steps.push(step);
    const changes = view.hasDatabase ? await observeDbChanges(view.db).catch(() => undefined) : undefined;
    try {
      return await run();
    } catch (error) {
      step.error = clip(view.redactor.text(error instanceof Error ? error.message : String(error)), 5_000);
      throw error;
    } finally {
      await changes?.().then((db) => { step.db = view.redactor.changes(db); }).catch(() => {});
      const problems = view.contract.slice(contract, contract + 20);
      if (problems.length) step.contract = problems.map((problem) => clip(view.redactor.text(problem), 2_000));
      step.end = Math.round(performance.now() - report.t0);
      report.active = false;
    }
  }

  /** After a scenario: its record goes to the `SLICETEST_REPORT` directory. `error` is the failure's message. */
  async scenario(scenario: FinishedScenario, env = process.env) {
    const dir = env.SLICETEST_REPORT;
    if (!dir) return;
    const { view, root } = this;
    try {
      const changes = view.hasDatabase ? await view.db.changesSinceStart().catch(() => ({})) : {};
      const sources = { history: view.http.requests, stubs: view.stubs.values(), grpc: view.grpc?.calls };
      const logs = view.app.scenarioLogs();
      const record: ScenarioRecord = {
        file: path.relative(root, scenario.file).replace(/\\/g, "/"),
        id: scenario.id,
        name: view.redactor.text(scenario.name),
        tags: scenario.tags?.map((tag) => view.redactor.text(tag)),
        status: scenario.failed ? "failed" : "passed",
        durationMs: Math.round(performance.now() - scenario.t0),
        startedAt: scenario.startedAt.toISOString(),
        events: buildEvents(sources, view.redactor, scenario.t0),
        activity: buildActivity(view.processes, view.mailbox, view.queryLog?.queries() ?? [], view.redactor, scenario.t0),
        steps: this.#current?.steps ?? [],
        db: view.redactor.changes(changes),
        mail: recordMail(view.mailbox, view.redactor),
        ...(scenario.failed ? { error: view.redactor.text(scenario.error ?? "the scenario failed"), diagnostics: clip(await diagnostics(view), 60_000) } : {}),
        ...(logs ? { appOutput: clip(view.redactor.text(logs), 40_000) } : {}),
      };
      await writeRecord(path.resolve(root, dir), record);
    } catch {
      // A report that can't be written must not fail the scenario it describes.
    }
  }
}
