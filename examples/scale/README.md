# Large schemas and large suites: what a reset and a run cost

How slicetest's per-scenario cost grows with the number of tables and scenarios, measured on one machine with generated projects, with the raw numbers kept. **This page gives no verdict about real projects.** The schemas and the app are synthetic; they show how the costs scale, not what your suite will take. Raw data: [`results/`](results/).

## The reset between scenarios: `reset.mjs`

```sh
npm run build
node examples/scale/reset.mjs   # TABLES=10,100,500 RESETS=30 ENGINES=postgres-container,postgres-local,mysql,sqlite
```

For each engine and table count it creates a fresh database with that many tables, each referencing one of the tables before it with ten children each (`t1`–`t10` reference `t0`, `t11`–`t20` reference `t1`, …): `t0` is like `users`, which most tables reach through foreign keys, and the last table is a leaf. Then it times `Db.reset()`, the step that runs before every scenario (list the tables, empty them, re-apply the seed; there is no seed here), `RESETS` times after a scenario that wrote nothing, one row in the leaf, or one row in the root. `DIST=<dir>` measures another build, e.g. the commit before a change; `LABEL` names the results file.

What it doesn't measure: the app, HTTP, stubs, worker start-up, or a schema with indexes, triggers and data. A Postgres in a container on another machine, or with a different `shared_buffers` or disk, will give other numbers.

## Whole runs: `suite.mjs`

```sh
npm run build
node examples/scale/suite.mjs   # TABLES=10,100,500 SCENARIOS=1,200 WORKERS=1,4 SHUFFLED=20 WRITES=root PER_FILE=20
```

It generates a project under `examples/scale/.work/` (ignored by git, removed at the end): the same tree of tables as a SQL migration, a Node app that inserts a row into a leaf table on `POST /items` (and one into the root first, with `WRITES=root`), and `SCENARIOS` YAML scenarios, `PER_FILE` to a file, that each post once and then check, through the response and `db` steps, that they see only their own rows with ids starting at 1. With `WRITES=root` every reset empties every table, since they all reach the root through `CASCADE`; that is the case a selective reset can't shorten. One scenario per file would mostly measure the app's start-up, which happens once per file with the default `app.scope: file`. Each combination runs once through the built CLI (`node dist/cli.js`, `--reporter dot`, `CI=1` so nothing is reused), and the script reports the wall time and the time per added scenario, `(time with the most scenarios − time with the fewest) / the difference`. Then it runs the largest project on the most workers `SHUFFLED` times with `--shuffle` and counts the runs that failed: a scenario that sees another's rows fails its `id: 1`.

What it doesn't measure: a real app's request handling, external services, or the cost of writing the scenarios. A run's wall time includes starting the database container and applying the migration once.

## Alternating two builds: `alternate.mjs`

```sh
BEFORE=<dist of the earlier build> node examples/scale/alternate.mjs   # TABLES=10,100,500 ROUNDS=20
```

For the case where the scenario wrote the root table: it runs the truncate of the earlier build and of this one by turns, on the same database in one `postgres:19-alpine` container, so both see the same disk state and machine load. Runs of `reset.mjs` made one after the other differed by more than the change on this machine.

## Results, 2026-12-08

One Linux VM (Intel Xeon @ 2.30GHz, 4 cores, 16 GiB), Node 22.23.5, Docker 29.9, `postgres:19-alpine`, the installed PostgreSQL 16, `mysql:9.7`, `node:sqlite`. Other processes weren't stopped, and repeated runs on this machine differ by tens of percent: read the differences below that are several times larger than that, not the small ones. "Before" is a build of `a3754eb`, the commit before Postgres resets started skipping empty tables; "after" is the build of that change.

**One reset** (`reset.mjs`, median of 30, ms; [before](results/2026-12-08-reset-before.json), [after](results/2026-12-08-reset-after.json)):

| Server | Tables | Nothing written | Leaf written | Root written |
|---|---:|---:|---:|---:|
| Postgres container, before | 10 / 100 / 500 | 14 / 99 / 529 | 13 / 98 / 289 | 11 / 113 / 316 |
| Postgres container, after | 10 / 100 / 500 | 3.5 / 5.9 / 18 | 6.2 / 8.3 / 21 | 21 / 127 / 306 |
| Installed Postgres 16, before | 10 / 100 / 500 | 14 / 73 / 175 | 12 / 70 / 199 | 8.6 / 70 / 386 |
| Installed Postgres 16, after | 10 / 100 / 500 | 1.8 / 3.5 / 12 | 3.0 / 5.0 / 14 | 12 / 33 / 252 |
| MySQL 9.7 (unchanged) | 10 / 100 / 500 | 3.6 / 8.6 / 144 | 8.2 / 13 / 139 | 8.5 / 17 / 189 |
| SQLite (unchanged) | 10 / 100 / 500 | 0.13 / 1.1 / 4.4 | 0.13 / 1.0 / 4.4 | 0.13 / 1.0 / 4.4 |

With the root written every table is truncated either way, and the "before" and "after" columns there come from runs made 20 minutes apart. Run by turns on one database ([alternate](results/2026-12-08-alternate.json), median of 20), the root case took 17.8 / 138 / 591 ms before and 20.5 / 134 / 564 ms after: the same, except the 2 to 3 ms the check for rows adds at 10 tables.

**Whole runs, 200 scenarios on 4 workers** (`suite.mjs`, one run each, wall time of the CLI; [leaf before](results/2026-12-08-suite-leaf-before.json), [leaf after](results/2026-12-08-suite-leaf-after.json), [root before](results/2026-12-08-suite-before.json), [root after](results/2026-12-08-suite-after.json)):

| Scenarios write | Tables | Before | After | Per added scenario, before → after |
|---|---:|---:|---:|---:|
| a leaf | 100 | 14.7 s | 7.3 s | 52 → 17 ms |
| a leaf | 500 | 43.1 s | 10.1 s | 182 → 24 ms |
| the root | 100 | 12.2 s | 14.8 s | 38 → 54 ms |
| the root | 500 | 45.7 s | 46.1 s | 194 → 201 ms |

On one worker with the root written, 500 tables took 562 ms per added scenario before and 490 ms after; 10 tables, 56 ms both times. These single runs move by about as much as the root rows differ, which is why the alternating measurement above is the one to read for that case.

**Repeated in random order:** the 500-table, 200-scenario project with the root written ran 20 times on 4 workers with `--shuffle`, after the change. 20 of 20 runs passed all 200 scenarios, each checking that its ids start at 1 and that it sees no other scenario's rows. That is 4,000 scenario runs without a leak in this one setup; it says nothing about apps that keep state outside the database ([state between scenarios](../../docs/state-isolation.md)).

Not measured by the runs above: MySQL and SQLite whole runs, macOS, a schema with data, indexes and triggers, and suites of thousands of scenarios. See the workflow runs below for the Windows measurements.

## Scheduled regression check

The [Scale benchmarks workflow](https://github.com/revo1290/slicetest/actions/workflows/performance.yml) runs weekly on Ubuntu with a PostgreSQL container and on Windows with the runner's local PostgreSQL. Its downloadable artifacts hold the raw reset and whole-run measurements for each OS. The job fails if a benchmark cannot run, a generated scenario fails in any of five fixed shuffled orders, or a 500-table selective reset exceeds half of the median full-cascade reset plus 25 ms on the same runner. Comparing the three workloads on one runner avoids applying a machine-specific absolute target.

To reproduce the regression check on a machine with PostgreSQL installed, run `npm run build`, set `TABLES=500`, `RESETS=20`, `ENGINES=postgres-local` and `SLICETEST_SCALE_CHECK=1`, then run `node examples/scale/reset.mjs`. Use `SLICETEST_SCALE_RESULTS` to send the output to a separate directory.
