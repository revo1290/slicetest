# Checking `--mutate` verdicts against real bugs

[`npx slicetest --mutate`](../../docs/cli.md#finding-missing-checks-npx-slicetest---mutate) doesn't touch the app's code. It changes what crosses the app's boundaries (an answer, a row, a call) and says which of those changes the scenarios notice. That is only useful if a real bug with the same effect gets the same verdict. This measurement writes 20 real bugs into the source of the [Node example](../node-api/server.mjs), one at a time, runs the scenarios against each, and compares the outcome with what `--mutate` had said about it on the unchanged app. Raw data: [`results/`](results/).

## Run it

```sh
npm run build
node examples/mutate-check/measure.mjs   # about a minute; writes results/<date>-measure.json
```

It needs a database server, as the examples do (`SLICETEST_DB_SERVER=local` for PostgreSQL installed on the machine).

Two suites are run: [`polls.scenario.yaml`](../scenarios/polls.scenario.yaml), the example's own, and [`thin.yaml`](thin.yaml), which sends much the same requests and checks little more than their statuses. The OpenAPI specs of the example are left out, because they notice some of the bugs on their own. `thin.yaml` isn't named `*.scenario.yaml`, so that ordinary runs of the examples leave it out.

## Results (2026-12-23)

One Linux cloud container (Intel Xeon @ 2.30 GHz, 4 cores), Node 22.24.0, Vitest 5.1.2, PostgreSQL 17 in Docker.

| Suite | `--mutate` says | Real bugs that fail a scenario | Verdicts that agree |
|---|---|---|---|
| `polls.scenario.yaml` | notices all 26 | 20 of 20 | 20 of 20 |
| `thin.yaml` | notices 3 of 23 | 3 of 20 | 20 of 20 |

`polls.scenario.yaml` alone took 2.1 s, and 3.8 s with `--mutate` (medians of 5 runs, whole command).

The example's suite wasn't at 26 to begin with. The first `--mutate` found two bugs it passed over: `GET /polls/:id` answering with another poll's `id`, and `/health` without its `ok`. Both checks were added because of it.

The [Python](../python-api) and [Spring Boot](../spring-boot-api/README.md) apps, which have the same API, were given to `--mutate` with the same `polls.scenario.yaml`: 26 of 26 each. No real bugs were written into those two.

## What this doesn't show

- One small app, with scenarios and bugs written by the author of the feature. The agreement is a check that the simulation is faithful for these bugs, not a rate to expect elsewhere.
- The 20 bugs are of the kinds `--mutate` simulates. Bugs it has no counterpart for (a wrong result only for an input no scenario sends, a slow query, a race, a missing permission check nobody tries) aren't in the list, and a score of 100% says nothing about them.
- A simulated value is only one wrong value. A real bug can produce a wrong value that a loose check (`$type`, a range) lets through.
