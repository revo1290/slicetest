import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { TestProject } from "vitest/node";
import type { ResolvedOptions } from "../config/config.js";
import { startDatabase } from "../database/provision.js";
import { buildAll } from "../environment/build.js";
import { annotate, appendSummary, failureAnnotations, failureSummary, onAzure, onGitHub, repoPath, scenarioSummary, uploadAzureSummary, writeCodeQuality, yamlFailures } from "../reporting/ci.js";
import { appSpecFile, coverageCacheFile, formatCoverage, formatUsage, OpenApiSpec } from "../protocols/openapi.js";
import { ProtoSchema } from "../protocols/grpc.js";
import { formatGrpcCoverage, formatGrpcUsage } from "../protocols/grpc-report.js";
import { machineNetwork, needsNetwork } from "../network/network.js";
import { readChecks } from "../mutation/check.js";
import { mutating } from "../mutation/probe.js";
import { belowScore, formatMutation, minScore, summarize } from "../mutation/report.js";
import { mergeRecordings, type Recording } from "../stubs/recording.js";
import { Redactor } from "../reporting/redact.js";
import { clearRecords, writeReport, type ReportCoverage, type ScenarioRecord } from "../reporting/report.js";
import { packageVersion } from "../cli/cli-run.js";
import "./provided.js";
import { markSetupFailed } from "./setup-state.js";
import { runFailures } from "./run-failures.js";
import { updateLastFailed } from "./last-failed.js";

/** Runs once per vitest run: start the database server, migrate a template database, hand its location to the workers. */
export default async function setup(project: TestProject) {
  const opts = project.getProvidedContext().slicetestOptions;
  project.provide("slicetestMutation", null);
  if (mutating()) {
    try {
      minScore();
      const recorded = Object.entries(opts.recordings).find(([, r]) => r.record);
      if (recorded) throw new Error(`slicetest: --mutate runs every scenario many times, and stub "${recorded[0]}" is recording from the real service. Record first, then mutate without SLICETEST_RECORD`);
      if (project.vitest.config.watch) throw new Error("slicetest: --mutate doesn't go with --watch; run it once the scenarios pass");
    } catch (e) {
      return failSetup(project, opts, e);
    }
  }
  // Checked once here, so a bad proxy URL or network.ca fails the run up front and warnings print once, not per worker.
  if (needsNetwork(opts)) {
    try {
      const { trust } = await machineNetwork(opts.root, opts.network);
      for (const w of trust.warnings) process.stderr.write(`slicetest: ${w}\n`);
    } catch (e) {
      return failSetup(project, opts, e);
    }
  }
  // Builds don't need the database, so they run while it starts.
  const builds = buildAll(opts);
  builds.catch(() => {});
  // No database (`db: false`): nothing to start or migrate, only the builds to wait for.
  let failure: unknown;
  const database = await (opts.db.none ? builds.then(() => undefined) : startDatabase(opts, builds)).catch((e: unknown) => {
    failure = e;
    return undefined;
  });
  if (failure) return failSetup(project, opts, failure);

  // Each worker writes the documented responses it saw here; they are merged when the run ends.
  const coverageDir = opts.openapi.app || opts.openapi.fromApp ? await mkdtemp(path.join(os.tmpdir(), "slicetest-coverage-")) : undefined;
  // Likewise for recordings made against real services, merged into the recordings files at the end.
  const recording = Object.values(opts.recordings).some((r) => r.record);
  const recordDir = recording ? await mkdtemp(path.join(os.tmpdir(), "slicetest-recordings-")) : undefined;
  // On GitHub Actions, failed YAML steps are collected here and turned into annotations at the end.
  const ciDir = onGitHub() ? await mkdtemp(path.join(os.tmpdir(), "slicetest-ci-")) : undefined;
  // Operations the app called on providers whose spec a stub has, reported at the end.
  const usageDir = Object.keys(opts.openapi.stubs).length || Object.keys(opts.grpc.stubs).length ? await mkdtemp(path.join(os.tmpdir(), "slicetest-usage-")) : undefined;
  // The app's gRPC methods (and statuses) the scenarios called.
  const grpcCoverageDir = opts.grpc.app ? await mkdtemp(path.join(os.tmpdir(), "slicetest-grpc-coverage-")) : undefined;
  // The first worker whose app wrote rows while starting says so here; the others stay quiet.
  const startupDir = opts.db.none ? undefined : await mkdtemp(path.join(os.tmpdir(), "slicetest-startup-"));
  // Workers leave what `--mutate` found on each scenario here; it is put together when the run ends.
  const mutationDir = mutating() ? await mkdtemp(path.join(os.tmpdir(), "slicetest-mutation-")) : undefined;
  if (mutationDir) project.provide("slicetestMutation", { dir: mutationDir, timeout: project.config.testTimeout });
  // Workers add a record per scenario here (SLICETEST_REPORT); the page is rendered from them when the run ends.
  const reportDir = process.env.SLICETEST_REPORT ? path.resolve(opts.root, process.env.SLICETEST_REPORT) : undefined;
  if (reportDir) await clearRecords(reportDir);
  project.provide("slicetestSetupError", "");
  project.provide("slicetestDb", { adminUrl: database?.adminUrl ?? "", template: database?.template ?? "", prefix: database?.prefix ?? "", coverageDir, recordDir, ciDir, usageDir, grpcCoverageDir, startupDir });

  return async () => {
    try {
      await database?.teardown();
    } finally {
      let coverage: ReportCoverage | undefined;
      if (coverageDir || grpcCoverageDir) {
        const partial = await partialRun(project);
        if (coverageDir) coverage = await reportCoverage(opts, coverageDir, partial);
        if (grpcCoverageDir) await reportGrpcCoverage(opts, grpcCoverageDir, partial);
      }
      if (mutationDir) await reportMutation(mutationDir, opts, await partialRun(project));
      if (startupDir) await rm(startupDir, { recursive: true, force: true });
      if (usageDir) await reportUsage(opts, usageDir);
      if (recordDir) await saveRecordings(opts, recordDir);
      if (ciDir) await reportToGitHub(ciDir);
      await reportElsewhere(project, opts);
      if (reportDir) await renderReport(reportDir, project, opts, coverage);
      await recordResults(project, opts.root);
    }
  };
}

/**
 * A setup that failed (a build, a migration, a container) fails every test file with its message. Thrown from here, Vitest
 * would print it under "Unhandled Errors" with a warning about false positives, as if slicetest had crashed.
 */
function failSetup(project: TestProject, opts: ResolvedOptions, error: unknown) {
  markSetupFailed();
  // Build and migration output, database URLs included.
  Redactor.from(opts.redact).error(error);
  project.provide("slicetestDb", { adminUrl: "", template: "", prefix: "" });
  project.provide("slicetestSetupError", error instanceof Error ? error.message : String(error));
  return () => reportElsewhere(project, opts);
}

/** The run's failures for Azure Pipelines and in a Code Quality report. A report that can't be written never fails the run. */
async function reportElsewhere(project: TestProject, opts: ResolvedOptions) {
  try {
    const redactor = Redactor.from(opts.redact);
    // Of every project: each one writes this file as it ends, and the last would leave only its own failures.
    if (process.env.SLICETEST_CODE_QUALITY) await writeCodeQuality(path.resolve(opts.root, process.env.SLICETEST_CODE_QUALITY), runFailures(project.vitest, redactor));
    if (!onAzure()) return;
    const failures = runFailures(project.vitest, redactor, project.name);
    for (const f of failures) annotate("error", f.message, { file: repoPath(f.file), line: f.line, title: f.scenario });
    await appendSummary(scenarioSummary(failures));
    await uploadAzureSummary();
  } catch (e) {
    process.stderr.write(`slicetest: couldn't write the CI report: ${(e as Error).message}\n`);
  }
}

/** The HTML report of the run. A page that can't be written is said so; it never fails the run. */
async function renderReport(dir: string, project: TestProject, opts: ResolvedOptions, coverage?: ReportCoverage) {
  try {
    const flaky = new Set<string>();
    const skipped: ScenarioRecord[] = [];
    const redactor = Redactor.from(opts.redact);
    const now = new Date();
    const modules = project.vitest.state.getTestModules().filter((m) => m.project.name === project.name);
    for (const module of modules) {
      const file = path.relative(opts.root, module.moduleId).replace(/\\/g, "/");
      for (const task of module.children.allTests()) {
        if (task.result().state === "passed" && task.diagnostic()?.retryCount) flaky.add(task.id);
        if (task.result().state === "skipped" && task.options.mode === "skip") {
          skipped.push({ file, id: task.id, name: redactor.text(task.name), status: "skipped", startedAt: now.toISOString(), durationMs: 0, db: {}, mail: [], events: [] });
        }
      }
    }
    const retainOnFailure = process.env.SLICETEST_TRACE === "retain-on-failure";
    const failedRun = Number(process.exitCode ?? 0) !== 0 || modules.some((module) => module.state() === "failed");
    const count = await writeReport(dir, await packageVersion(), now, { skipped, flaky, coverage, retainOnFailure, failedRun });
    if (!count && retainOnFailure && !failedRun) return;
    process.stdout.write(`\nslicetest: report of ${count} scenario${count === 1 ? "" : "s"} written to ${path.join(dir, "index.html")}\n`);
  } catch (e) {
    process.stderr.write(`slicetest: couldn't write the report to ${dir}: ${(e as Error).message}\n`);
  }
}

/** Remembers which scenarios failed, for `npx slicetest --failed`, and says how to run only those. */
async function recordResults(project: TestProject, root: string) {
  try {
    const modules = project.vitest.state.getTestModules().filter((m) => m.project.name === project.name);
    const results = modules.flatMap((m) => {
      // A file whose setup failed (the app didn't start) reports its scenarios as skipped, not failed.
      const setupFailed = m.state() === "failed";
      return [...m.children.allTests()].map((t) => {
        const state = t.result().state;
        const failed = state === "skipped" && setupFailed && t.options.mode === "run";
        // moduleId uses "/" on Windows too; the list holds native paths, as the CLI passes them on.
        return { file: path.resolve(m.moduleId), name: t.name, state: failed ? "failed" : state };
      });
    });
    if (!results.length) return;
    await updateLastFailed(root, results);
    const failed = results.filter((r) => r.state === "failed").length;
    if (failed && process.env.SLICETEST_CLI) process.stdout.write(`\nslicetest: ${failed} scenario(s) failed. Run only those again with: npx slicetest --failed\n`);
  } catch (e) {
    // Never fail a run over the convenience list; say why it wasn't kept.
    process.stderr.write(`slicetest: couldn't record the failed scenarios for --failed: ${(e as Error).message}\n`);
  }
}

/**
 * Why this run covers only part of the suite (a file or name filter, tags, a shard), or undefined for a full run.
 * Coverage then says little about the suite, so `minCoverage` isn't enforced and the cache for `gen --uncovered` is kept.
 */
async function partialRun(project: TestProject): Promise<string | undefined> {
  try {
    const config = project.vitest.config as { testNamePattern?: RegExp; shard?: unknown; bail?: number };
    if (config.bail && project.vitest.state.getCountOfFailedTests() > 0) return "stopped by --bail after a failure";
    if (config.testNamePattern) return `only scenarios matching ${config.testNamePattern}`;
    if (process.env.SLICETEST_TAGS) return `only tags ${process.env.SLICETEST_TAGS}`;
    if (config.shard) return "one shard";
    const all = (await project.globTestFiles()).testFiles.length;
    const ran = project.vitest.state.getFiles().filter((f) => f.projectName === project.name).length;
    if (ran > 0 && ran < all) return `${ran} of ${all} files`;
  } catch {
    // An API this Vitest version lacks: treat the run as complete, as before.
  }
  return undefined;
}

async function readCoverageHits(dir: string) {
  const hits = new Set<string>();
  for (const file of await readdir(dir)) {
    for (const key of JSON.parse(await readFile(path.join(dir, file), "utf8")) as string[]) hits.add(key);
  }
  return hits;
}

function failCoverage(kind: "OpenAPI" | "gRPC", message: string, file?: string) {
  // Throwing from teardown is reported as a crash by Vitest.
  console.error(`slicetest: ${message}\n`);
  if (file) annotate("error", message, { file: repoPath(file), title: `slicetest: ${kind} coverage` });
  process.exitCode = 1;
}

function coverageShortfall(report: { covered: number; total: number; percent: number }, min?: number) {
  const actual = report.total ? (report.covered * 100) / report.total : 100;
  if (min === undefined || actual >= min) return undefined;
  return report.percent < min ? `${report.percent}%` : `${report.covered}/${report.total}`;
}

async function reportCoverage(opts: ResolvedOptions, dir: string, partial?: string) {
  const { app, fromApp, minCoverage } = opts.openapi;
  const file = app ? path.resolve(opts.root, app) : undefined;
  try {
    const hits = await readCoverageHits(dir);
    let spec: OpenApiSpec;
    if (fromApp) {
      const label = `GET ${fromApp}`;
      const text = await readFile(appSpecFile(dir), "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (text === undefined) {
        if (!partial && minCoverage) failCoverage("OpenAPI", `couldn't check openapi.minCoverage (${minCoverage}%): no spec was collected from ${label}`);
        return;
      }
      spec = OpenApiSpec.parse(text, label);
    } else {
      spec = await OpenApiSpec.load(file!, app);
    }
    const report = formatCoverage(spec, hits);
    // For `slicetest gen --uncovered`.
    const cache = coverageCacheFile(opts.root);
    if (!partial) await mkdir(path.dirname(cache), { recursive: true }).then(() => writeFile(cache, JSON.stringify([...hits]))).catch(() => {});
    console.log(`\n${opts.openapi.report === "full" ? report.text : report.summary}${partial ? `\n(partial run: ${partial}; openapi.minCoverage is checked on full runs)` : ""}\n`);
    await appendSummary(report.markdown);
    const shortfall = coverageShortfall(report, minCoverage);
    if (!partial && shortfall) failCoverage("OpenAPI", `OpenAPI coverage ${shortfall} is below openapi.minCoverage (${minCoverage}%)`, file);
    return { covered: report.covered, total: report.total, percent: report.percent, table: Redactor.from(opts.redact).text(report.text) };
  } catch (e) {
    if (partial || !minCoverage) throw e;
    failCoverage("OpenAPI", `couldn't check openapi.minCoverage (${minCoverage}%): ${(e as Error).message}`, file);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(appSpecFile(dir), { force: true });
  }
}

async function reportGrpcCoverage(opts: ResolvedOptions, dir: string, partial?: string) {
  const { proto, include, minCoverage } = opts.grpc.app!;
  const file = path.resolve(opts.root, proto[0]!);
  try {
    const hits = await readCoverageHits(dir);
    const report = formatGrpcCoverage(await ProtoSchema.load(proto, include, opts.root, "grpc.proto"), hits);
    console.log(`\n${report.text}${partial ? `\n(partial run: ${partial}; grpc.minCoverage is checked on full runs)` : ""}\n`);
    await appendSummary(report.markdown);
    const shortfall = coverageShortfall(report, minCoverage);
    if (!partial && shortfall) failCoverage("gRPC", `gRPC coverage ${shortfall} is below grpc.minCoverage (${minCoverage}%)`, file);
  } catch (e) {
    if (!partial && minCoverage) failCoverage("gRPC", `couldn't check grpc.minCoverage (${minCoverage}%): ${(e as Error).message}`, file);
    else console.error(`slicetest: couldn't report gRPC coverage: ${(e as Error).message}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** What `--mutate` found. Bugs nothing noticed fail the run only below SLICETEST_MIN_SCORE. */
async function reportMutation(dir: string, opts: ResolvedOptions, partial?: string) {
  try {
    const summary = summarize(await readChecks(dir));
    const { text, markdown } = formatMutation(summary, opts.root);
    console.log(`\n${text}${partial ? `(partial run: ${partial}; scenarios left out may notice more, and --min-score is checked on full runs)\n` : ""}`);
    await appendSummary(markdown);
    const short = partial ? undefined : belowScore(summary, minScore());
    if (short) {
      console.error(`slicetest: ${short}\n`);
      process.exitCode = 1;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function reportUsage(opts: ResolvedOptions, dir: string) {
  try {
    const used = new Map<string, Set<string>>();
    for (const file of await readdir(dir)) {
      for (const [name, keys] of Object.entries(JSON.parse(await readFile(path.join(dir, file), "utf8")) as Record<string, string[]>)) {
        const set = used.get(name) ?? new Set<string>();
        for (const k of keys) set.add(k);
        used.set(name, set);
      }
    }
    for (const [name, p] of Object.entries(opts.grpc.stubs)) {
      const keys = used.get(name);
      if (!keys) continue;
      const report = formatGrpcUsage(name, await ProtoSchema.load(p.proto, p.include, opts.root, `stubs.${name}.grpc.proto`), keys);
      console.log(`\n${report.text}\n`);
      await appendSummary(report.markdown);
      if (report.deprecated.length) {
        annotate("warning", `The app calls methods ${p.proto.join(", ")} marks deprecated: ${report.deprecated.join(", ")}`, { file: repoPath(path.resolve(opts.root, p.proto[0]!)), title: `slicetest: deprecated ${name} API` });
      }
    }
    for (const [name, file] of Object.entries(opts.openapi.stubs)) {
      const keys = used.get(name);
      if (!keys) continue;
      const report = formatUsage(name, await OpenApiSpec.load(path.resolve(opts.root, file), file), keys);
      console.log(`\n${report.text}\n`);
      await appendSummary(report.markdown);
      if (report.deprecated.length) {
        annotate("warning", `The app calls operations ${file} marks deprecated: ${report.deprecated.join(", ")}`, { file: repoPath(path.resolve(opts.root, file)), title: `slicetest: deprecated ${name} API` });
      }
    }
  } catch (e) {
    console.error(`slicetest: couldn't report API usage: ${(e as Error).message}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function reportToGitHub(dir: string) {
  try {
    const failures = await yamlFailures(dir);
    for (const line of failureAnnotations(failures)) console.log(line);
    await appendSummary(failureSummary(failures));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function saveRecordings(opts: ResolvedOptions, dir: string) {
  try {
    const files = await readdir(dir);
    for (const [name, r] of Object.entries(opts.recordings)) {
      const added: Recording[] = [];
      for (const f of files.filter((f) => f.startsWith(`${name}.`)).sort()) added.push(...(JSON.parse(await readFile(path.join(dir, f), "utf8")) as Recording[]));
      if (added.length === 0) continue;
      await mergeRecordings(path.resolve(opts.root, r.file), r.upstream, added);
      console.log(`slicetest: recorded ${added.length} call(s) to ${r.upstream} in ${r.file}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
