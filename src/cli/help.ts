/** `npx slicetest --help`. */
import { CONFIG_NAMES } from "../config/config.js";

export const HELP = `Usage: slicetest [filters...] [options]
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
      --mutate         Check the scenarios themselves: run each one again with a bug in the
                       app's answers, rows and calls, one at a time, and list the bugs that
                       no scenario notices (works for an app in any language)
      --min-score <n>  With --mutate: fail when the scenarios notice less than n% of them
      --diagrams <dir> Write a Mermaid sequence diagram of every scenario to <dir>,
                       one Markdown page per scenario file
      --report <dir>   Write an HTML report to <dir>/index.html: every scenario's calls to the
                       app and the stubs in time order, with bodies and database changes
      --code-quality <file> Write the failures as a GitLab Code Quality report, which
                       shows them in the merge request
      --trace <mode>   on, off, or retain-on-failure (default off). Uses slicetest-report/
                       unless --report sets a different directory
  -v, --version        Show the version
  -h, --help           Show this help

Config (paths are relative to the config file; every option: docs/configuration.md):
  app:      { command, build, env, cwd, ready: { path } | { log } | { grpc: true }, readyTimeout,
              scope, restart, reset: { path }, idle: { path } }
  db:       false | { migrate: { atlas: { dir } } | { sql } | { command, inputs, env }, engine, seed,
              url, image, server, acceptEula, schemas, keep, ignoreChanges, factory: { epoch }, reuse, queries, neon }
  stubs:    [name | { name, openapi | grpc: { proto, include }, autoReply, upstream, recordings, hosts }]
  services: { name: { command, build, env, cwd, ready, readyTimeout, restart, reset: { path }, idle: { path } } }
  containers: { name: { image, port, env, command, ready: { log }, reset } }
  mail:     true    SMTP server at {{mail.host}} / {{mail.port}}
  auth:     true | { audience, claims }   OpenID issuer at {{auth.issuer}} / {{auth.jwks}}
  openapi:  file | { spec, minCoverage, report: summary | full } | { fromApp: "/v3/api-docs" }
  grpc:     { proto, include, separatePort, minCoverage }   the app's own gRPC API
  http:     { headers, query, follow, timeout }   defaults for every request
  redact:   false | { keys, headers, columns, patterns, defaults }   hidden from output
  network:  { proxy, noProxy, ca }   company proxy and CA files
  browser:  { url, name, headless, screenshots }   the page of scenarios from slicetest/browser
  timeout:  20000   default scenario timeout in ms (--timeout overrides it)
  workers:  2       most Vitest workers, each with its own app and database
  offline:  true    refuse calls to hosts no stub answers
  strictStubs: true fail scenarios with stub routes the app never called
  include:  [globs]  default ["**/*.scenario.{yaml,yml}"]
`;
