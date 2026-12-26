#!/usr/bin/env node
/**
 * `npx slicetest`: run YAML scenarios without writing any JavaScript.
 * Reads slicetest.config.yaml (the same options as the Vitest plugin) and
 * drives Vitest programmatically.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseConfigText } from "./config/config-file.js";
import { compatStart, failedSelection, packageVersion, parseCliArgs, runOptions } from "./cli/cli-run.js";
import { CONFIG_NAMES, type CliConfig } from "./config/config.js";
import { HELP } from "./cli/help.js";
import { minScore } from "./mutation/report.js";

export type { CliConfig } from "./config/config.js";

export async function main(argv = process.argv.slice(2)) {
  // Its own options: --json there is a request body, not list's switch.
  if (argv[0] === "session") {
    const { sessionCommand } = await import("./session/session-cli.js");
    return sessionCommand(argv.slice(1));
  }
  const { values, positionals } = parseCliArgs(argv);
  if (values.version) {
    process.stdout.write(`${await packageVersion()}\n`);
    return;
  }
  if (values.help) {
    process.stdout.write(HELP);
    return;
  }
  if (values.run && positionals[0] !== "init") throw new Error("slicetest: --run goes with init (npx slicetest init --run); a plain npx slicetest already runs the scenarios");
  if (positionals[0] === "show-report") {
    const { showReport } = await import("./cli/show-report.js");
    await showReport(positionals[1] ?? process.env.SLICETEST_REPORT ?? "slicetest-report");
    return;
  }
  if (positionals[0] === "init") {
    const { init } = await import("./cli/init.js");
    const { files, notes, tips } = await init(process.cwd(), { force: values.force });
    process.stdout.write(`Created ${files.join(", ")}.\n\nWhat was detected (check these in the config):\n${notes.map((n) => `  - ${n}`).join("\n")}\n`);
    if (tips.length) process.stdout.write(`\nTips:\n${tips.map((n) => `  - ${n}`).join("\n")}\n`);
    if (!values.run) {
      process.stdout.write("\nNext: npx slicetest doctor checks what a run needs, then npx slicetest runs the scenarios.\n(npx slicetest init --run does all three.)\n");
      return;
    }
    const configPath = path.resolve(CONFIG_NAMES[0]!);
    process.stdout.write("\nChecking what a run needs (npx slicetest doctor):\n");
    const { doctor, formatChecks } = await import("./cli/doctor.js");
    const checks = await doctor(configPath);
    process.stdout.write(formatChecks(checks));
    if (checks.some((c) => c.status === "fail")) {
      process.stdout.write(`\nFix the ✗ above (in ${CONFIG_NAMES[0]} or your machine), then run npx slicetest.\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write("\nRunning the scenarios (npx slicetest):\n");
    await runScenarios(configPath, values, []);
    if (process.exitCode) {
      process.stdout.write(`\nThe config is written, but the first run failed; the output above says why. Fix ${CONFIG_NAMES[0]} (or the app) and run npx slicetest again.\n`);
    }
    return;
  }

  const configPath = values.config
    ? path.resolve(values.config)
    : CONFIG_NAMES.map((n) => path.resolve(n)).find((p) => existsSync(p));
  if (positionals[0] === "mcp") {
    // Nothing else may write to stdout: it carries the protocol.
    const { serveMcp, SQL_MODES } = await import("./session/mcp.js");
    const sql = values.sql as (typeof SQL_MODES)[number] | undefined;
    if (sql !== undefined && !SQL_MODES.includes(sql)) throw new Error(`slicetest mcp: --sql takes ${SQL_MODES.join(", ")}, got "${sql}"`);
    await serveMcp(values.config, undefined, { sql });
    return;
  }
  if (positionals[0] === "doctor") {
    const { doctor, formatChecks } = await import("./cli/doctor.js");
    const checks = await doctor(configPath);
    process.stdout.write(formatChecks(checks));
    if (checks.some((c) => c.status === "fail")) process.exitCode = 1;
    return;
  }
  if (positionals[0] === "gen") {
    const config = configPath && existsSync(configPath) ? parseConfigText<CliConfig>(await readFile(configPath, "utf8"), configPath) : undefined;
    const configOpenapi = config?.openapi;
    const spec = values.spec ?? (typeof configOpenapi === "object" ? configOpenapi.spec : configOpenapi);
    if (!spec) throw new Error("slicetest gen: no OpenAPI spec. Pass --spec openapi.yaml, or set `openapi` in the config.");
    const root = values.spec || !configPath ? process.cwd() : path.dirname(configPath);
    const { gen } = await import("./cli/gen.js");
    const { written, skipped, count, needsAuth } = await gen(root, { spec, out: values.out, uncovered: values.uncovered, force: values.force });
    const lines = [
      count === 0 ? "Every documented response is already covered; nothing to generate." : `${count} scenario(s) for the responses in ${spec}.`,
      ...written.map((f) => `  wrote   ${f}`),
      ...skipped.map((f) => `  skipped ${f} (exists; --force to overwrite)`),
      ...(needsAuth && count > 0 && !config?.auth
        ? ["", "The spec requires bearer tokens: requests carry `auth:`. Add `auth: true` to the config and point the app's JWT settings at {{auth.issuer}} / {{auth.jwks}}."]
        : []),
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }
  if (positionals[0] === "import") {
    const har = positionals[1];
    if (!har) throw new Error("slicetest import: which HAR file? e.g. npx slicetest import session.har");
    const config = configPath && existsSync(configPath) ? parseConfigText<CliConfig>(await readFile(configPath, "utf8"), configPath) : undefined;
    const root = configPath && config ? path.dirname(configPath) : process.cwd();
    const declared = (config?.stubs ?? []).flatMap((s) => (typeof s === "object" && s.upstream ? [s] : []));
    let targets = declared.map((s) => ({ name: s.name, upstream: s.upstream!, file: path.resolve(root, s.recordings ?? `recordings/${s.name}.yaml`) }));
    if (values.stub) {
      const known = targets.find((t) => t.name === values.stub);
      const upstream = values.upstream ?? known?.upstream;
      if (!upstream) throw new Error(`slicetest import: stub "${values.stub}" has no upstream in the config; pass --upstream https://api.example.com`);
      targets = [{ name: values.stub, upstream, file: known?.file ?? path.resolve(root, `recordings/${values.stub}.yaml`) }];
    }
    if (targets.length === 0) throw new Error("slicetest import: no stub to import into. Give stubs an `upstream` in the config, or pass --stub <name> --upstream <url>.");
    const { importHar } = await import("./stubs/har.js");
    const { Redactor } = await import("./reporting/redact.js");
    if (config?.redact !== undefined) (await import("./config/config.js")).resolveOptions(config, root);
    const { written, skipped, others } = await importHar(path.resolve(har), targets, Redactor.from(config?.redact));
    const lines = [
      ...written.map((w) => `  ${w.name}: ${w.count} recording(s) → ${path.relative(process.cwd(), w.file)}`),
      ...(written.length === 0 ? [`No requests in ${har} go to ${targets.map((t) => t.upstream).join(", ")}.`] : []),
      ...(skipped ? [`  skipped ${skipped} preflight, aborted or binary request(s)`] : []),
      ...(others.length ? ["", "Requests to other hosts (not imported):", ...others.slice(0, 10).map(([h, n]) => `  ${h} (${n})`), "Import one with --stub <name> --upstream <url>."] : []),
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
    if (written.length === 0) process.exitCode = 1;
    return;
  }
  if (positionals[0] === "list") {
    const root = configPath && existsSync(configPath) ? path.dirname(configPath) : process.cwd();
    const { listScenarios, formatList, listJson } = await import("./cli/list.js");
    const config = configPath && existsSync(configPath) ? parseConfigText<CliConfig>(await readFile(configPath, "utf8"), configPath) : undefined;
    const listed = await listScenarios(root, { filters: positionals.slice(1), name: values.name, tags: values.tag?.join(","), include: config?.include });
    process.stdout.write(values.json ? listJson(listed) : formatList(listed));
    if (listed.errors.length) process.exitCode = 1;
    return;
  }
  if (!configPath || !existsSync(configPath)) {
    process.stderr.write(`slicetest: no config found. Run "npx slicetest init" to create ${CONFIG_NAMES[0]} (see --help).\n`);
    process.exitCode = 1;
    return;
  }
  if (positionals[0] === "record") {
    const { include: _, ...options } = parseConfigText<CliConfig>(await readFile(configPath, "utf8"), configPath);
    const { record } = await import("./record/record-cli.js");
    await record(configPath, options, { out: values.out, port: values.port ? Number(values.port) : 0 });
    return;
  }
  await runScenarios(configPath, values, positionals);
}

/** The scenarios of the config at `configPath`, run through Vitest: what plain `npx slicetest` does. */
async function runScenarios(configPath: string, values: ReturnType<typeof parseCliArgs>["values"], positionals: string[]) {
  const { include, ...options } = parseConfigText<CliConfig>(await readFile(configPath, "utf8"), configPath);

  if (values["min-score"] !== undefined && !values.mutate) throw new Error("slicetest: --min-score goes with --mutate (npx slicetest --mutate --min-score 80)");
  if (values.mutate) {
    for (const flag of ["watch", "update", "repeats"] as const) if (values[flag]) throw new Error(`slicetest: --mutate doesn't go with --${flag}; it runs the scenarios again on its own, without changing any file`);
    process.env.SLICETEST_MUTATE = "1";
    if (values["min-score"] !== undefined) process.env.SLICETEST_MIN_SCORE = values["min-score"];
    minScore();
  }
  const selection = await failedSelection(path.dirname(configPath), values, positionals);
  if (selection.message) process.stdout.write(`${selection.message}\n`);
  if (!selection.filters) return;
  // Workers inherit the environment; a relative directory is taken from where the command runs.
  process.env.SLICETEST_CLI = "1";
  if (values.diagrams) process.env.SLICETEST_DIAGRAMS = path.resolve(values.diagrams);
  const trace = values.trace;
  if (trace !== undefined && trace !== "on" && trace !== "off" && trace !== "retain-on-failure") {
    throw new Error("slicetest: --trace takes on, off, or retain-on-failure");
  }
  if (trace) process.env.SLICETEST_TRACE = trace;
  if (values.report || trace === "on" || trace === "retain-on-failure") {
    process.env.SLICETEST_REPORT = path.resolve(values.report ?? process.env.SLICETEST_REPORT ?? "slicetest-report");
  }
  if (trace === "off") delete process.env.SLICETEST_REPORT;
  if (values["code-quality"]) process.env.SLICETEST_CODE_QUALITY = path.resolve(values["code-quality"]);
  if (values.tag?.length) process.env.SLICETEST_TAGS = values.tag.join(",");
  const { loadVitest } = await import("./cli/vitest-support.js");
  const vitestNode = await loadVitest();
  if (include === undefined) {
    const { includeFor, unrunScenarios } = await import("./cli/unrun-scenarios.js");
    const unrun = await unrunScenarios(path.dirname(configPath));
    if (unrun.length) {
      const add = ["**/*.scenario.{yaml,yml}", ...(await includeFor(path.dirname(configPath), unrun))].map((glob) => JSON.stringify(glob)).join(", ");
      const shown = `${unrun.slice(0, 3).join(", ")}${unrun.length > 3 ? ` and ${unrun.length - 3} more` : ""}`;
      process.stderr.write(`slicetest: not run: ${shown}. npx slicetest runs *.scenario.yaml unless the config says otherwise; to run these too, add to ${path.basename(configPath)}:\n  include: [${add}]\n`);
    }
  }
  const { slicetestPlugin, YAML_SCENARIOS } = await import("./runner/vitest-plugin.js");
  const start = compatStart(vitestNode);
  const run = runOptions(values);
  const vitest = await start(
    selection.filters,
    {
      config: false,
      root: path.dirname(configPath),
      include: include ?? [YAML_SCENARIOS],
      watch: !!values.watch,
      run: !values.watch,
      testNamePattern: selection.name,
      ...run,
    },
    { plugins: [slicetestPlugin(options, { include: include ?? [YAML_SCENARIOS], configFile: configPath, repeats: run.repeats })] },
  );
  if (!values.watch) await vitest?.close();
}

main().catch((e) => {
  process.stderr.write(`${e instanceof Error ? e.message : e}\n`);
  process.exitCode = 1;
});
