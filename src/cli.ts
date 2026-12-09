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


const HELP = `Usage: slicetest [filters...] [options]
       slicetest init [--force] [--run]
       slicetest gen [--spec <file>] [--out <dir>] [--uncovered] [--force]
       slicetest doctor [--config <file>]
       slicetest record [--out <file>] [--port <n>]
       slicetest session start | request <METHOD> <path> | save <name> | stop | …
       slicetest mcp [--config <file>] [--sql off|read|write]
       slicetest import <file.har> [--stub <name>] [--upstream <url>]
       slicetest list [filters...] [--tag <tag>] [-t <pattern>] [--json]
       slicetest show-report [directory]

Runs *.scenario.yaml files against your app, as configured in slicetest.config.yaml.
\`slicetest init\` looks at the project and writes a starting config and scenario;
with --run it goes on to \`slicetest doctor\` and a first run.
\`slicetest gen\` writes scenario skeletons for the documented responses of the
app's OpenAPI spec; with --uncovered, only for those the last run didn't produce.
\`slicetest doctor\` checks the config, the container runtime or database server,
migrations, commands and spec files, and says what to fix.
\`slicetest record\` starts everything and a proxy in front of the app: use the app
through it (a browser, curl), press Enter, and get the session as a YAML scenario.
\`slicetest session\` keeps everything running and reports what each request did
(database changes, stub calls, SQL, app output); \`session save\` writes the requests
as a scenario. See \`slicetest session --help\`.
\`slicetest mcp\` serves the session commands as MCP tools over stdio (needs
@modelcontextprotocol/sdk installed). Its session_db runs one read-only query (--sql read);
--sql off takes raw SQL away, --sql write lets it write.
\`slicetest list\` shows the YAML scenarios (file, line, tags, steps) and which ones
--tag / -t / filters select, without starting anything; --json for tools.
\`slicetest import\` turns a HAR file (the browser's network panel: "Save all as
HAR"; Charles, mitmproxy, Proxyman) into recordings for the stubs whose
\`upstream\` it has requests for, so they replay the real service's answers.

Options:
  -c, --config <file>  Config file (default: ${CONFIG_NAMES.join(" / ")} in the current directory)
  -w, --watch          Re-run on changes
  -t, --name <pattern> Only run scenarios whose name matches
      --failed         Only run the scenarios that failed the last time they ran
      --tag <tag>      Only run scenarios with this tag (repeat for any of several;
                       !tag leaves those out), like SLICETEST_TAGS=smoke,!slow
      --spec <file>    gen: OpenAPI file (default: \`openapi\` from the config)
      --out <dir>      gen: where to write scenarios (default: scenarios)
                       record: the scenario file (default: scenarios/recorded-<time>.scenario.yaml)
      --port <n>       record: the proxy's port (default: any free port)
      --stub <name>    import: only this stub (with --upstream, one not in the config)
      --upstream <url> import: the real service's base URL for --stub
      --uncovered      gen: only responses the last run didn't cover
      --force          init, gen: overwrite existing files
      --run            init: then check with doctor and run the scenarios
  -u, --update         Rewrite snapshots (\`snapshot: true\` steps) that no longer match
      --reporter <name> Vitest reporter: default, verbose, dot, junit, json, tap,
                       github-actions (repeat for several)
      --output-file <file> Where junit / json / tap reporters write
      --shard <i/n>    Run the i-th of n parts of the suite (split CI jobs)
      --shuffle        Run scenarios in a random order (the seed is printed), to find
                       ones that depend on another's leftovers
      --seed <n>       With --shuffle: repeat the order of that seed
      --retry <n>      Run a failing scenario up to n more times
      --repeats <n>    Run every scenario n more times, each after a fresh reset; one
                       failure fails it (finds flaky ones that --retry would hide)
      --bail <n>       Stop the run after n failed scenarios
      --timeout <ms>   How long a scenario may run (default 5000), unless it sets its own
      --diagrams <dir> Write a Mermaid sequence diagram of every scenario to <dir>,
                       one Markdown page per scenario file
      --report <dir>   Write an HTML report to <dir>/index.html: every scenario's calls to the
                       app and the stubs in time order, with bodies and database changes
      --trace <mode>   on, off, or retain-on-failure (default off). Uses slicetest-report/
                       unless --report sets a different directory
  -v, --version        Show the version
  -h, --help           Show this help

Config (paths are relative to the config file):
  app:      { command, env, cwd, ready: { path } | { log }, readyTimeout, restart, reset: { path }, idle: { path } }
  db:       { migrate: { atlas: { dir } } | { sql } | { command, inputs }, engine, seed, url, image, schemas, keep, ignoreChanges, reuse, queries }
  stubs:    [name | { name, openapi, autoReply, upstream, recordings }]
  services: { name: { command, env, cwd, ready, restart, reset: { path }, idle: { path } } }
  containers: { name: { image, port, env, command, ready: { log }, reset } }
  mail:     true    SMTP server at {{mail.host}} / {{mail.port}}
  auth:     true | { audience, claims }   OpenID issuer at {{auth.issuer}} / {{auth.jwks}}
  openapi:  file | { spec, minCoverage }
  http:     { headers, query, timeout }
  timeout:  20000   default scenario timeout in ms (--timeout overrides it)
  offline:  true    refuse calls to hosts no stub answers
  strictStubs: true fail scenarios with stub routes the app never called
  include:  [globs]  default ["**/*.scenario.{yaml,yml}"]
`;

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
    const { files, notes } = await init(process.cwd(), { force: values.force });
    process.stdout.write(`Created ${files.join(", ")}.\n\nWhat was detected (check these in the config):\n${notes.map((n) => `  - ${n}`).join("\n")}\n`);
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
  if (values.tag?.length) process.env.SLICETEST_TAGS = values.tag.join(",");
  const vitestNode = await import("vitest/node");
  const { version } = vitestNode;
  if (Number.parseInt(version, 10) < 4) {
    process.stderr.write(`slicetest: needs Vitest 4 or later, and this project has Vitest ${version}. Upgrade it (npm i -D vitest@latest), or run slicetest from a folder with its own package.json.\n`);
    process.exitCode = 1;
    return;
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
    { plugins: [slicetestPlugin(options, { include: include ?? [YAML_SCENARIOS], configFile: configPath })] },
  );
  if (!values.watch) await vitest?.close();
}

main().catch((e) => {
  process.stderr.write(`${e instanceof Error ? e.message : e}\n`);
  process.exitCode = 1;
});
