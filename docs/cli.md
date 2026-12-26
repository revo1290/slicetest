# Command line

[Documentation](README.md) · [README](../README.md)

`npx slicetest` runs YAML scenarios without a Vitest config, and its subcommands help write and debug them: `--watch` and `--failed`, `--mutate` to check the scenarios themselves, `gen` from an OpenAPI spec, `record` by using the app, `session` to try a change against the running app, reports for [GitHub Actions](#on-github-actions), [GitLab](#on-gitlab-ci) and [Azure Pipelines](#on-azure-pipelines), and `doctor` to check a machine before a run. `init` is covered in [Getting started](getting-started.md), `import` in [Stubs, contracts and protocols](stubs-and-contracts.md#from-a-har-file-npx-slicetest-import) and `mcp` in [Using a coding agent](coding-agents.md).

## Without any JavaScript: `npx slicetest`

Put the plugin options in `slicetest.config.yaml` and run the CLI. It needs Node, but no `package.json` scripts, TypeScript or Vitest config. To add TypeScript scenarios later, `slicetest()` without options in a `vitest.config.ts` reads the same file (`slicetest("path/to/config.yaml")` for another one):

```yaml
# slicetest.config.yaml
app:
  command: python server.py
  env: { PORT: "{{app.port}}", DATABASE_URL: "{{db.url}}", SLACK_WEBHOOK_URL: "{{stub.slack}}/hook" }
  ready: { path: /health }
db:
  migrate: { command: alembic upgrade head }
stubs: [slack]
```

```sh
npx slicetest                 # every *.scenario.yaml under the config's directory (`include` in the config changes that)
npx slicetest polls -t voting # filter by file and scenario name
npx slicetest --watch         # re-run on changes to scenarios and to the app's own source (any language)
npx slicetest --failed        # only the scenarios that failed the last time they ran
npx slicetest list --tag smoke # what would run: file, line, tags, steps (--json for tools: schema/list-output.schema.json)
npx slicetest -u              # rewrite `snapshot: true` snapshots that no longer match
npx slicetest --reporter junit --output-file reports/slicetest.xml   # GitLab, Jenkins, CircleCI test reports
npx slicetest --code-quality gl-code-quality-report.json   # the failures on their lines in a GitLab merge request (below)
npx slicetest --shard 2/4     # the second of four parts, for parallel CI jobs
npx slicetest --shuffle       # scenarios in a random order (the seed is printed): a scenario that only passes after another one leans on state the reset doesn't clear
npx slicetest --shuffle --seed 1791208846  # that order again
npx slicetest --retry 2       # run a failing scenario up to twice more (each attempt after a fresh reset)
npx slicetest --repeats 5     # run every scenario five more times, each after a fresh reset, and fail if any run fails: finds the flaky one that --retry would hide
npx slicetest --mutate        # which bugs in the app would no scenario notice? (below)
npx slicetest --mutate --min-score 90   # and fail when they notice less than 90% of them
npx slicetest --report out/report   # also write an HTML report of the run to out/report/index.html
npx slicetest --bail 1        # stop after the first failed scenario, to fail early on CI
npx slicetest --timeout 30000 # how long a scenario may run, 5000 ms by default; `timeout:` in the config sets it for every run, and a scenario's own `timeout` still wins
npx slicetest --version       # the installed version; an unknown option names the nearest one
```

TypeScript scenarios (`*.test.ts` files that import `slicetest` or `slicetest/browser`) run here only when `include` lists them; without `include`, and with no Vitest config that uses the plugin, the run starts by naming the ones it leaves out.

A mistake in a scenario or the config, and a setup that failed (a build, a migration), print their message without the frames of slicetest, Vitest and Node. `SLICETEST_DEBUG=1 npx slicetest` keeps every frame, for reporting a bug in slicetest itself.

## Watch mode, and running only what failed

`--watch` reruns a scenario file when you save it, as Vitest does, and also when the app's own source changes, whatever its language: every file under the `cwd` of `app` and of each of `services` counts, except what builds, runs and tools write there (`node_modules`, `__pycache__`, `target`, `build`, `dist`, `bin`, `obj`, `tmp`, `log`, `.venv`, `vendor`, `*.log`, SQLite files, snapshots, …), files git ignores, test files and scenarios (Vitest reruns those itself), and what the run writes (`--diagrams`, `--output-file`). After such a change, `app.build` (and each service's `build`) runs again, the app is started fresh for the rerun, and every scenario runs:

```
slicetest: app/handlers.py changed; restarting the app and rerunning
```

When the rebuild fails, every scenario fails with the build's output until the next change fixes it, rather than running against the previous build. A change to the migrations (`db.migrate`'s `sql`, `atlas` directory or `inputs`) or to the config file can't be applied by a rerun, because the template database is migrated once per run; slicetest says so, and the next `npx slicetest --watch` picks it up.

After every run, slicetest remembers which scenarios failed (in `node_modules/.cache/slicetest/last-failed.json`) and ends a failing run with `Run only those again with: npx slicetest --failed`. `--failed` runs only those, with the same filters as `-t`: a scenario that passes leaves the list, one that wasn't run keeps its place, and when the app couldn't start, every scenario of that file counts as failed. It can't be combined with `-t` or file filters; `--tag`, `--retry` and `--watch` work with it.

## Finding missing checks: `npx slicetest --mutate`

A scenario that sends a request and checks only the status passes whatever the app stores. `--mutate` looks for gaps like this. Every scenario that passes is run again, each time with one bug in what the app does, and the run ends with the bugs that no scenario noticed:

```
slicetest: the scenarios notice 1 of 13 bugs (7%). They all still pass when the app does this:

POST /orders → 201
  ✗ leaves id, item, createdAt out of the response
    check  expect: { json: { id: 1, item: tea, createdAt: { $type: string } } }
  ✗ doesn't store the new lines row
  ✗ stores another note in lines
    check  - { db: lines, where: { note: first of tea }, expect: { count: 1 } }
  …
```

`check` is a line for the scenario it was tried in, YAML or TypeScript, with the values of the run. Those are what the app did, not what it should do: compare them with the requirement before pasting one.

With Vitest, set `SLICETEST_MUTATE=1` (and `SLICETEST_MIN_SCORE=90`) for `npx vitest run`. The app isn't changed or rebuilt, so its language doesn't matter. The bugs are made at its boundaries:

| Where | The app … |
|---|---|
| A response | answers 500 instead of its 2xx or 3xx, or 200 instead of an error; leaves a JSON field out or gives it another value; leaves out the last entry of a list; sends an empty body |
| The rows a request wrote | doesn't store a new row; stores another value in a column; leaves an updated column as it was; doesn't delete the row |
| A call to a stub | never makes it, makes it twice, or sends another value in a field of its JSON body, form or GraphQL variables |

- A bug is counted once for the whole run, by endpoint (`POST /orders`, `GET /orders/:id`), status and place, and one scenario that notices it is enough.
- A scenario first runs again with nothing changed. Response fields that differ between the two runs (a time, a random token) are only expected to be there. A scenario that fails this second run is listed under `Not tried:` with the reason, as is one that calls real hosts.
- A bug the database refuses (a foreign key, a unique index) isn't counted.
- After a run with a bug failed, the scenario runs once more unchanged. If that fails too, the app's memory may be the reason (what the interrupted run left there, a rate limit the reruns used up): the app is restarted and the bug tried again, and only a failure on the fresh app counts. A scenario that no longer passes after a restart either is listed under `Not tried:`.
- What a scenario registers with `onTestFinished` runs after each of its runs, and `expect.assertions()` counts each run on its own. A scenario with a failed `expect.soft` isn't judged.
- At most 300 bugs are tried per scenario; the report says when there were more.
- The scenario runs many times, so side effects outside what slicetest resets (files, a cache of your own) happen many times too.

**What it costs.** One or two reruns of the scenario per bug. A bug noticed by an earlier scenario isn't tried again. `polls.scenario.yaml` in the examples took 2.1 s without and 3.8 s with it ([measurement](../examples/mutate-check/README.md)). A scenario that waits (`within`, `vi.waitFor`) takes longer, since a check that waits for something the bug took away waits until its time is up. Narrow it with the usual filters: `npx slicetest orders -t refund --mutate`.

**On CI.** Bugs that go unnoticed don't fail the run on their own. `--min-score <n>` does when less than n% are noticed, or when no bug could be tried; a run filtered by file, `-t`, `--tag` or a shard is exempt, as it is from `minCoverage`. On GitHub Actions the job summary gets the list as a table.

**Not combined with** `--watch`, `--update`, `--repeats` or recording. **Not tried**: gRPC (the app's own and stubs), mail, what a browser page receives, response headers and cookies, rows written by a GET, after the response arrived or by overlapping requests, and tables without a primary key. What a score does and doesn't say is in [guarantees](guarantees.md#--mutate).

## Scenarios from your OpenAPI spec: `npx slicetest gen`

```sh
npx slicetest gen                 # uses `openapi` from slicetest.config.yaml, or --spec openapi.yaml
npx slicetest gen --uncovered     # only the documented responses the last run didn't produce
```

writes `scenarios/<resource>.gen.scenario.yaml` with one scenario per documented response. Requests are built from the spec's examples and schemas. A path that needs an id gets a step that creates the resource first through the collection's `POST` and captures its id. A 404 on a made-up id and a 400/422 on an empty body are runnable as is; other responses are generated as `skip: true` scenarios marked TODO, so the skipped list in the test output is what's left to cover. Existing files are kept unless you pass `--force`.

Operations that the spec protects with a bearer token (`http: bearer`, `oauth2` or `openIdConnect` security) get `auth:` on their requests, with the scopes the spec requires in the token's `scope` claim, and their 401 responses become runnable scenarios that send no token. With [`auth`](api.md#auth-an-openid-issuer-and-test-tokens) in the config, the generated scenarios run against the app's real token checks.

The generated expectations come from the spec, so a mistake in the spec is copied into them; review the scenarios before committing them, as you would code (see [tests written by an AI agent](guarantees.md#tests-written-by-an-ai-agent)).

`--uncovered` reads the coverage the last run left in `node_modules/.cache/slicetest/`. So you can run the suite, look for ✗ in the coverage table, run `gen --uncovered` and fill in the TODOs.

## Record a scenario by using the app: `npx slicetest record`

`record` writes a scenario from one pass through the app. It starts the database, the stubs and the app exactly as a test run would, plus a proxy in front of the app:

```
$ npx slicetest record
Recording. Use the app through http://127.0.0.1:52301 (it forwards to http://127.0.0.1:52288).
Everything it does is captured: responses, calls to stubs, database changes.
Press Enter (or Ctrl+C) to finish and write the scenario.

Wrote scenarios/recorded-20261001-091500.scenario.yaml: 3 request(s), 1 stub route(s), changes in polls, votes.
Replay it with: npx slicetest scenarios/recorded-20261001-091500.scenario.yaml
```

Point a browser, curl, Postman or a mobile build at the proxy URL and go through the flow. The scenario it writes has:

- a `stub` step for every answer a stubbed service gave (from `autoReply`, or a real service with `upstream` and `SLICETEST_RECORD`), so the replay needs neither;
- a `request` step per request with the status and body to expect, where dates and UUIDs only have to be strings, and a `capture` for any value that a later request reuses (`POST /orders` → `GET /orders/{{id}}`);
- `received` steps for the calls the app made to stubs, and a closing `changes` step with the rows written per table.

Requests for scripts, styles and images are left out. The file starts with a comment of what to review: it is a starting point, and the assertions that matter to you are yours to tighten. `--out` names the file, `--port` fixes the proxy's port.

## Try a change against the running app: `npx slicetest session`

While you (or a coding agent) are still writing an endpoint, `session` shows what a request actually did, without writing a scenario first. It starts the database, the stubs, `services` and the app the way a run does (with Docker, or PostgreSQL installed on the machine), keeps them running, and returns once the app is ready. Each request then reports what happened while it ran. Say the handler just written for `POST /polls` also writes a vote and posts to Slack twice:

```
$ npx slicetest session start
Session running. The app is at http://127.0.0.1:41377.
$ npx slicetest session stub slack POST /hook --status 200 --body ok
$ npx slicetest session request POST /polls --json '{"title":"Dogs or cats?","a":"Dogs","b":"Cats"}'
POST /polls → 201 (14ms)  {"id":2}
  content-type: application/json

database changes:
  polls: 1 inserted
    + {"id":2,"title":"Dogs or cats?","option_a":"Dogs","option_b":"Cats"}
  votes: 1 inserted
    + {"id":1,"poll_id":2,"choice":"a"}

stub calls:
  slack: POST /hook → 200
  slack: POST /hook → 200

SQL (4 statements, most frequent first):
  …

app output: (none)
```

`session start` also prints what the start-up had to say, such as [rows the app wrote while starting](state-isolation.md), which the session has emptied: the app's output goes to the session's log, where it would be missed.

Here the stray `votes` row and the second Slack call are visible before any test exists. The report has the response, and for that request only: database changes, stub calls (one no route answered comes with the closest route and the first difference), OpenAPI mismatches, the SQL with `db.queries`, mail, calls to hosts no stub intercepts, the app's and services' output, and a process that exited. With `app.idle` it waits for the app's background work first. `--format json` gives the same as JSON, with `"schemaVersion": 1` first; [schema/session-output.schema.json](../schema/session-output.schema.json) describes each command's answer.

```sh
npx slicetest session request GET /polls/2 -H 'Accept-Language: ja'   # also --form, --body, --auth [--claims '{"sub":"u1"}']
npx slicetest session request gRPC orders.v1.Orders/PlaceOrder --json '{"customer_id":"c1","amount":1200}' -H 'x-tenant: t1'   # the app's gRPC API: status and reply
npx slicetest session stub billing gRPC billing.v1.Billing/Charge --json '{"id":"ch_1"}'   # or --status UNAVAILABLE; a list for a stream
npx slicetest session make polls '{"title":"Tea?"}'                  # a row that fits the schema (--count n)
npx slicetest session db votes --where '{"poll_id":2}'               # or --sql 'select …'
npx slicetest session reset                                          # database back to the seed, stubs and cookies cleared
npx slicetest session save polls-create                              # the steps since start / reset → scenarios/polls-create.scenario.yaml
npx slicetest session stop
npx slicetest polls-create                                           # from then on, an ordinary scenario
```

When the app's source changes (by the same rules as `--watch`), the next request runs `app.build`, restarts the app and services and says so; an app that exited is started again too. A change to the migrations or the config needs `session stop` and `start`, and the report says that instead. Cookies the app sets are kept from request to request.

Credentials in a report show as [`[redacted]`](configuration.md#secrets-in-output-redact). To send one the app issued, refer to the earlier response instead of copying it: `{{last.json.<path>}}` is the value in the latest response that has it, and `save` writes it as a `capture`.

```sh
npx slicetest session request POST /login --json '{"email":"a@example.com","password":"test-password"}'   # → {"access_token":"[redacted]"}
npx slicetest session request GET /me -H 'Authorization: Bearer {{last.json.access_token}}'
```

`save` writes the `stub` and `make` steps and the requests in the order they ran (gRPC ones as `grpc:` steps and gRPC stub steps), the status and body each request got as its expectation (dates and UUIDs loosened, as `record` does), a `capture` for any value a later request reuses, the calls the app made to stubs, and the rows written per table. Those expectations are what the app answered, not what it should answer: review them before committing. A credential in a response is expected by its type (`{ $type: string }`) and one in a stub's reply is written as `[redacted]`. Detected secret inputs are replaced with environment references. The file header and command output list the variable names and their locations. Set them to test values before replaying: `{{env.NAME}}` takes text and `{{envJson.NAME}}` takes JSON for values such as a number or object. A reference in the request line takes a URL-encoded path and query. `--out` names the file, `--force` overwrites it.

One session runs per project; its address is in `node_modules/.cache/slicetest/session.json` and its output in `session.log` next to it. The control URL listens on `127.0.0.1` only and takes a random token from that file; the file and the log are readable by their owner only (on Windows, by the directory's permissions).

## On GitHub Actions

Nothing to configure. When `GITHUB_ACTIONS` is set, a failing YAML step is annotated on its own line of the `.scenario.yaml` file in the pull request (Vitest already does this for TypeScript tests), and the job summary gets a table of the failed steps and the OpenAPI coverage table, with ✅ / ❌ per documented response. A coverage below `minCoverage` is annotated on the spec file.

## On GitLab CI

Two reports show failures in the merge request. JUnit lists the failed scenarios, with their file. `--code-quality <file>` (`SLICETEST_CODE_QUALITY` with Vitest) writes a [Code Quality report](https://docs.gitlab.com/ci/testing/code_quality/) that puts each failure on its line: the failed step of a YAML scenario, the failed assertion of a TypeScript one. A run without failures writes an empty list.

```yaml
# .gitlab-ci.yml
slicetest:
  image: node:24
  services: ["postgres:18"]
  variables:
    POSTGRES_PASSWORD: test
    SLICETEST_DATABASE_URL: postgres://postgres:test@postgres:5432/postgres
  script:
    - npm ci
    - npx slicetest --reporter default --reporter junit --output-file slicetest.xml --code-quality gl-code-quality-report.json
  artifacts:
    when: always
    reports:
      junit: slicetest.xml
      codequality: gl-code-quality-report.json
```

GitLab compares the Code Quality report with the target branch's, so run the job there too. Paths in it start at `CI_PROJECT_DIR`.

## On Azure Pipelines

Nothing to configure. When `TF_BUILD` is set, each failed scenario is logged as an issue with its file and line, YAML and TypeScript, and the run's summary page gets a table of them and the OpenAPI coverage. A coverage below `minCoverage` is logged on the spec file. For the Tests tab, publish the JUnit file:

```yaml
# azure-pipelines.yml
steps:
  - script: npm ci
  - script: npx slicetest --reporter default --reporter junit --output-file slicetest.xml
  - task: PublishTestResults@2
    condition: succeededOrFailed()
    inputs: { testResultsFormat: JUnit, testResultsFiles: slicetest.xml }
```

## On Jenkins and other CI systems

`--reporter junit --output-file slicetest.xml` is what they read (`junit 'slicetest.xml'` in a Jenkinsfile, `store_test_results` on CircleCI). A failed YAML step's file and line are at the start of its message.

This repository's CI runs on GitHub Actions. The output for the others is tested against their documented formats, not on their servers.

## Checking the setup: `npx slicetest doctor`

Checks what a run needs before it starts, instead of failing with a timeout halfway: the Vitest a run would get (older than 4, or one that doesn't load, fails; one outside the tested range warns), the config, the container runtime or the installed PostgreSQL a run would start, with its version against `db.image` and the user it runs as under root (or the database server at `db.url` / `SLICETEST_DATABASE_URL`, with the password hidden), the migrations, seed and working directories, the `atlas` CLI, `mysql2` for MySQL, `mssql` and an accepted license for SQL Server, the programs the app and services start, the OpenAPI files and missing recordings, Playwright and its browser when `browser` is set, whether each image is there or can be pulled, and, for a project with `hosts`, `offline`, recordings or `network`, the upstream proxy and the CAs it found ([Corporate networks](corporate-network.md#checking-it-npx-slicetest-doctor)). Each problem says what to do, and the exit code is 1 when something must be fixed, so it also works as the first step of a CI job.

```
  ✓ Node.js 24.13.0
  ✓ config slicetest.config.yaml
  ✗ no database server
      no container runtime (Could not find a working container runtime strategy), and no PostgreSQL installed (looked on PATH, in /usr/lib/postgresql/*/bin, /usr/pgsql-*/bin). Start Docker or a Podman machine (`podman machine start`), install PostgreSQL, or set SLICETEST_DATABASE_URL / db.url to an existing database server
  ✓ migrations migrations
  ! stub github: no recordings yet (recordings/github.yaml)
      run once with SLICETEST_RECORD=github to record https://api.github.com

1 problem(s) to fix before running.
```
