import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import { configDefaults } from "vitest/config";
import { CONFIG_NAMES, resolveOptions, type ResolvedOptions, type SlicetestOptions } from "../config/config.js";
import { buildAll } from "../environment/build.js";
import { parseConfigText } from "../config/config-file.js";
import { mutating } from "../mutation/probe.js";
import { parseScenarioFile, YamlScenarioError } from "../scenario-yaml/parse.js";
import { userFrames } from "./stack-frames.js";
import { setupFailed } from "./setup-state.js";
import { appDirs, classifyChange, gitIgnored } from "./watch.js";
import type { TestProject, Vitest } from "vitest/node";

/**
 * Reads a slicetest.config.yaml, so the CLI and a vitest.config share one file.
 * `file` is relative to `root`; without it the first of CONFIG_NAMES in `root` is used.
 * The CLI-only `include` is dropped.
 */
export function loadConfigFile(root: string, file?: string): SlicetestOptions {
  const found = file ? path.resolve(root, file) : CONFIG_NAMES.map((n) => path.join(root, n)).find((p) => existsSync(p));
  if (!found || !existsSync(found)) {
    throw new Error(`slicetest: ${file ? `config file ${found} not found` : `no ${CONFIG_NAMES.join(" / ")} in ${root}; pass the options to slicetest({ ... }) or run "npx slicetest init"`}`);
  }
  const { include: _, ...options } = parseConfigText<SlicetestOptions & { include?: unknown }>(readFileSync(found, "utf8"), found);
  return options;
}

/** YAML scenario files are picked up next to the regular test files. */
export const YAML_SCENARIOS = "**/*.scenario.{yaml,yml}";
const YAML_ID = /\.scenario\.ya?ml$/;

const here = path.dirname(fileURLToPath(import.meta.url));
// Resolve sibling modules with this file's own extension, so it works from both src (.ts) and dist (.js).
const ext = path.extname(fileURLToPath(import.meta.url));

/**
 * The Vitest plugin. Pass the options, or the path of a slicetest.config.yaml (relative to the
 * Vitest root), or nothing to read the slicetest.config.yaml next to the Vitest config.
 */
export function slicetest(options?: SlicetestOptions | string): Plugin {
  return slicetestPlugin(options);
}

/**
 * @internal `include`: the CLI's test files, used as they are instead of extending Vitest's.
 * `configFile`: the file the CLI read the options from. `repeats`: its `--repeats`.
 */
export function slicetestPlugin(options?: SlicetestOptions | string, cli: { include?: string[]; configFile?: string; repeats?: number } = {}): Plugin {
  let root: string | undefined;
  let watch: AppWatch | undefined;
  return {
    name: "slicetest",
    config(config) {
      const root = path.resolve(config.root ?? process.cwd());
      // Mutated rather than returned: a returned list would replace Vitest's default include instead of extending it.
      const test = ((config as { test?: { include?: string[]; testTimeout?: number } }).test ??= {});
      test.include = cli.include ?? [...(test.include ?? configDefaults.include), YAML_SCENARIOS];
      const resolved = resolveOptions(typeof options === "object" ? options : loadConfigFile(root, options), root);
      const configFile = cli.configFile ?? (typeof options === "object" ? undefined : configFilePath(root, options));
      watch = new AppWatch(resolved, configFile ? [configFile] : []);
      return {
        test: {
          // One app per worker means module state (the running app) must survive from file to file.
          ...(resolved.app.scope === "worker" ? { isolate: false } : {}),
          // Vitest runs projects with different maxWorkers in separate groups and wants a distinct
          // groupOrder for each; one per worker count keeps slicetest projects out of each other's way.
          ...(resolved.workers ? { maxWorkers: resolved.workers, sequence: { groupOrder: 1000 + resolved.workers } } : {}),
          globalSetup: [path.join(here, `global-setup${ext}`)],
          setupFiles: [path.join(here, `setup-file${ext}`)],
          provide: { slicetestOptions: resolved, slicetestWatch: {}, ...(cli.repeats ? { slicetestRepeats: cli.repeats } : {}) },
          hookTimeout: 120_000,
          // Not forced: a testTimeout the project or `--timeout` already set is the more specific choice.
          ...(resolved.timeout && test.testTimeout === undefined ? { testTimeout: resolved.timeout } : {}),
        },
      } as Record<string, unknown>;
    },
    transform(code, id) {
      const file = id.split("?")[0]!;
      if (!YAML_ID.test(file)) return;
      let doc;
      try {
        doc = { ...parseScenarioFile(code, path.relative(root ?? process.cwd(), file) || file), path: file };
      } catch (e) {
        if (!(e instanceof YamlScenarioError) || process.env.SLICETEST_DEBUG) throw e;
        // Not thrown here: Vite adds its plugin name, the file and its own frames to a transform error.
        const thrown = `Object.assign(new Error(${JSON.stringify(e.message)}), { stack: ${JSON.stringify(`Error: ${e.message}`)} })`;
        return { code: `throw ${thrown};\n`, map: null };
      }
      const runtime = JSON.stringify(path.join(here, `../scenario-yaml/run${ext}`));
      return { code: `import { defineYamlScenarios } from ${runtime};\ndefineYamlScenarios(${JSON.stringify(doc)});\n`, map: null };
    },
    // Vitest answers a failed global setup with "No test files found" above the real error, whatever files there are.
    configureVitest({ vitest, project }) {
      if (vitest.config.watch) watch?.start(vitest, project);
      // A run with a bug in place would otherwise write what it saw as the new snapshot.
      if (mutating()) for (const config of [vitest.config, project.config]) config.snapshotOptions.updateSnapshot = "none";
      // Vitest reads this from the root config; the project's own copy answers for errors found while collecting.
      const keep = userFrames(path.resolve(here, ".."));
      for (const config of [vitest.config, project.config]) {
        const theirs = config.onStackTrace;
        config.onStackTrace = (error, frame) => (theirs?.(error, frame) === false ? false : keep(error, frame));
      }
      const { logger } = vitest;
      const print = logger.printNoTestFound as typeof logger.printNoTestFound | undefined;
      if (!print) return;
      logger.printNoTestFound = (filters) => {
        if (!setupFailed()) print.call(logger, filters);
      };
    },
    // `config.root` is often unset; the resolved root is the one relative paths should follow.
    configResolved(resolved) {
      root = resolved.root;
      const provided = (resolved as { test?: { provide?: { slicetestOptions?: { root: string } } } }).test?.provide;
      if (provided?.slicetestOptions) provided.slicetestOptions.root = resolved.root;
    },
  };
}

/** Where junit / json reporters write (`--output-file`): a rerun writes them again. */
function reportFiles(vitest: Vitest) {
  const out = vitest.config.outputFile as string | Record<string, string> | undefined;
  const files = typeof out === "string" ? [out] : Object.values(out ?? {});
  return files.map((f) => path.resolve(vitest.config.root, f));
}

function configFilePath(root: string, file?: string) {
  return file ? path.resolve(root, file) : CONFIG_NAMES.map((n) => path.join(root, n)).find((p) => existsSync(p));
}

/**
 * Watch mode for the app: Vitest only sees the test files and what they import, so a change to the
 * app's own source (in any language) reruns every scenario, after `build`, with the app restarted.
 */
class AppWatch {
  #vitest: Vitest | undefined;
  #changed = new Set<string>();
  #hinted = new Set<string>();
  #ignored: (file: string) => boolean;

  constructor(
    readonly opts: ResolvedOptions,
    readonly configFiles: string[],
  ) {
    this.#ignored = gitIgnored(opts.root);
  }

  start(vitest: Vitest, project: TestProject) {
    this.#vitest = vitest;
    // On the root config: Vitest reads watch triggers only there, and each project's plugin adds its own.
    (vitest.config.watchTriggerPatterns ??= []).push({ pattern: /./, testsToRun: (file) => this.testsToRun(file, project) });
    // Vite watches the root; an app beside it (cwd: ../api) has to be added.
    const outside = appDirs(this.opts).filter((d) => path.relative(vitest.config.root, d).startsWith(".."));
    if (outside.length) vitest.vite.watcher.add(outside);
    vitest.onTestsRerun(async () => {
      if (!this.#changed.size) return;
      const files = [...this.#changed];
      this.#changed.clear();
      const builds = [this.opts.app, ...Object.values(this.opts.services)].some((p) => p.build);
      const named = files.length > 3 ? `${files.slice(0, 3).join(", ")} and ${files.length - 3} more` : files.join(", ");
      vitest.logger.log(`slicetest: ${named} changed; ${builds ? "rebuilding and rerunning" : "restarting the app and rerunning"}`);
      let buildError: string | undefined;
      if (builds) {
        buildError = await buildAll(this.opts).then(() => undefined, (e: Error) => e.message);
      }
      // Not a skipped rerun: the old build would pass or fail scenarios for code that is no longer there.
      project.provide("slicetestWatch", { buildError });
    });
  }

  testsToRun(file: string, project: TestProject): string[] | undefined {
    const vitest = this.#vitest;
    if (!vitest) return;
    const change = classifyChange(
      file,
      this.opts,
      {
        isTest: (f) => vitest.projects.some((p) => p.matchesTestGlob(f)),
        isIgnored: this.#ignored,
        outputs: [...(process.env.SLICETEST_DIAGRAMS ? [process.env.SLICETEST_DIAGRAMS] : []), ...(process.env.SLICETEST_REPORT ? [process.env.SLICETEST_REPORT] : []), ...(process.env.SLICETEST_CODE_QUALITY ? [process.env.SLICETEST_CODE_QUALITY] : []), ...reportFiles(vitest)],
      },
      this.configFiles,
    );
    if (!change) return;
    const name = path.relative(vitest.config.root, file).replace(/\\/g, "/");
    if (change.kind === "restart") {
      if (!this.#hinted.has(file)) vitest.logger.log(`slicetest: ${change.reason}. Stop --watch and start it again to apply it.`);
      this.#hinted.add(file);
      return;
    }
    this.#changed.add(name);
    return vitest.state.getFiles().filter((f) => f.projectName === project.name).map((f) => f.filepath);
  }
}

export type { SlicetestOptions } from "../config/config.js";
