# Getting started

From a project with no slicetest in it to a scenario of your own, and the loop you work in after that. The app can be in any language; slicetest itself runs on Node.js 22.22, 24.7 or 26 and later releases of those lines (CI mostly uses 24). [日本語の README](../README.ja.md) covers the same steps.

## 1. Install

```sh
npm i -D slicetest vitest
```

In a project without a `package.json` (Python, Go, Ruby, PHP, Java, …), run `npm init -y` first; the app itself doesn't change.

If npm stops with `ERESOLVE` and names `@types/node`, the project has a version Vitest 5 doesn't accept (it asks for 22, or 24 and later; a project made by `create-next-app` had 20 when this was written). Install a newer one in the same command: `npm i -D @types/node@22 vitest slicetest`.

A database in a container needs Docker or Podman; without them, PostgreSQL installed on the machine is used instead ([Without Docker](databases.md#without-docker-postgresql-installed-on-the-machine)). SQLite needs nothing, and an existing Postgres server works too: set `SLICETEST_DATABASE_URL`.

## 2. From nothing to a first run

```sh
npx slicetest init --run
```

This does three things, and stops at the first one that needs your action:

1. **Writes the files.** `slicetest.config.yaml` (how to start the app, the database, migrations, stubs) and `scenarios/smoke.scenario.yaml`. Everything `init` guessed is listed in the output and as comments at the top of the config: check those lines first.
2. **Checks what a run needs** (`slicetest doctor`): the container runtime, installed PostgreSQL or database server, the migrations, the commands the app starts with, spec files. A `✗` stops here and says what to do, for example:

   ```
     ✗ no database server
         … Start Docker or a Podman machine (`podman machine start`), install PostgreSQL, or set SLICETEST_DATABASE_URL / db.url to an existing database server
   ```

   Fix it and run `npx slicetest`.
3. **Runs the scenarios.** If the first run fails, the config stays and the output says why. The usual causes are an app that doesn't read its port from `PORT` (it must listen on `{{app.port}}`), one that listens on `"localhost"` and ends up on `[::1]` only (slicetest calls `127.0.0.1`), a `ready` path the app doesn't answer, or a migration command that needs another variable; the app's own output is shown next to the error.

`init` without `--run` only writes the files; `npx slicetest doctor` and `npx slicetest` are the other two steps.

## 3. A scenario of your own

Say the app has `POST /todos`, which stores a row in `todos` and tells a notification service about it. The notification service is a stub: add it to the config and give the app its URL.

```yaml
# slicetest.config.yaml (the parts that change)
app:
  env:
    PORT: "{{app.port}}"
    DATABASE_URL: "{{db.url}}"
    NOTIFY_URL: "{{stub.notify}}"   # the app reads its base URL from here
stubs: [notify]
```

```yaml
# scenarios/todos.scenario.yaml
# yaml-language-server: $schema=../node_modules/slicetest/schema/scenario.schema.json
scenarios:
  - name: creating a todo stores it and sends a notification
    steps:
      - stub: notify
        on: POST /messages
        reply: { status: 202 }

      - request: POST /todos
        json: { title: Buy milk }
        expect:
          status: 201
          json: { id: { $type: number }, title: Buy milk }
        capture: { todoId: json.id }

      - db: todos
        where: { id: "{{todoId}}" }
        expect: { rows: [{ title: Buy milk, done: false }] }

      - received: notify
        call: POST /messages
        when: { json: { text: "New todo: Buy milk" } }

      - changes:                 # and nothing else was written
          todos: { inserted: 1 }
```

Expected `json` and `rows` are subsets, so only the keys you name are checked; `$type`, `$regex`, `$gte` and the other [matchers](yaml-scenarios.md) loosen a value. Before every scenario the tables are emptied and the stubs forget their routes and calls ([what is reset and what isn't](state-isolation.md)).

Run it:

```sh
npx slicetest todos
```

When a step fails, the output names the file and line, and a `--- slicetest ---` block shows what happened during that scenario: the requests and responses, calls to stubs no route answered (with the closest route and the first difference), the database changes, and the app's output.

## 4. Rerun while you work

```sh
npx slicetest --watch
```

Save a scenario and that file runs again. Save a file of the app (in any language) and every scenario runs again, with the app rebuilt (`app.build`) and started fresh:

```
slicetest: app/handlers.py changed; restarting the app and rerunning
```

Build outputs, logs, caches and files git ignores don't count, so the app writing a log doesn't start another run. A change to the migrations or to the config needs a new `--watch`; slicetest says so when it happens.

Without watching, run only what failed:

```sh
npx slicetest            # … 2 scenario(s) failed. Run only those again with: npx slicetest --failed
npx slicetest --failed   # only those two; when they pass, they leave the list
```

## 5. In CI

On GitHub Actions there's nothing to configure: failed YAML steps are annotated on their line in the pull request, and the job summary has the failed steps and the OpenAPI coverage.

```yaml
# .github/workflows/slicetest.yml
on: [push, pull_request]
jobs:
  slicetest:
    runs-on: ubuntu-latest   # has Docker
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with: { node-version: 24 }
      - run: npm ci
      - run: npx slicetest doctor
      - run: npx slicetest
```

Add the steps your app needs to start (a Python venv, `bundle install`, a JDK) before `npx slicetest`. For [GitLab CI](cli.md#on-gitlab-ci), [Azure Pipelines](cli.md#on-azure-pipelines) and [others](cli.md#on-jenkins-and-other-ci-systems), see the command line page.

## Next steps

- [Stubs checked against the provider's OpenAPI spec](stubs-and-contracts.md#openapi-contracts-for-your-app-and-for-stubs), and [recording a real service](stubs-and-contracts.md#recording-a-real-service) once to replay it offline.
- [`npx slicetest record`](cli.md#record-a-scenario-by-using-the-app-npx-slicetest-record): use the app through a proxy and get a scenario of what happened.
- [`npx slicetest gen`](cli.md#scenarios-from-your-openapi-spec-npx-slicetest-gen): scenarios for the responses your OpenAPI spec documents.
- [TypeScript scenarios](configuration.md) with the Vitest plugin, when you need more than YAML offers.
- [What each check does and doesn't guarantee](guarantees.md).
