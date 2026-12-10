# The session loop, on a mistaken change, and how long one check takes

What [`slicetest session`](../../docs/cli.md#try-a-change-against-the-running-app-npx-slicetest-session) is for, run on this repository's example app, with the raw numbers kept. **This page gives no verdict.** It is one machine and one small app; it shows what can be measured and what the data looks like. Raw data: [`results/`](results/).

## The loop: `demo.mjs`

```sh
npm run build
node examples/agent-loop/demo.mjs
```

It copies `../node-api` to a temporary directory (outside the repository, so git's ignore rules don't hide the edits) and puts in the kind of change an agent makes by mistake: creating a poll also writes a vote and notifies Slack twice (faults M2 and M4 of [`../comparison`](../comparison/README.md)). Then, through the built CLI:

1. `session start`, `session stub slack POST /hook --status 200 --body ok`, `session request POST /polls`. The first report already shows both mistakes:

   ```
   POST /polls → 201 (…ms)  {"id":2}

   database changes:
     polls: 1 inserted
       + {"id":2,"title":"Dogs or cats?","option_a":"Dogs","option_b":"Cats"}
     votes: 1 inserted
       + {"id":1,"poll_id":2,"choice":"a"}

   stub calls:
     slack: POST /hook → 200
     slack: POST /hook → 200
   ```

2. The original `server.mjs` is written back and the same request sent again: the report starts with `note: server.mjs changed; restarted the app`, has one `polls` row and one Slack call.
3. `session reset`, the stub and the request once more, `session save polls-create`, `session stop`.
4. `npx slicetest scenarios/polls-create.scenario.yaml` passes. With the mistake put back, it fails on `received slack POST /hook`: `expected … 1 time(s), got 2`, with the stray `votes` row in the failure output.

The script checks each of these and stops if one doesn't hold. The saved scenario's expectations are what the fixed app answered; they pin the Slack call count and the tables written, not the Slack text or the row's values. Tightening those is the review step (`docs/guarantees.md`).

## How long one check takes: `measure.mjs`

```sh
npm run build
node examples/agent-loop/measure.mjs          # RUNS=5 STARTS=3 REQUESTS=20 EDITS=3; writes results/<date>-measure.json
STACKS=node SERVERS=local node examples/agent-loop/measure.mjs
```

For each app and each way of starting the database, wall-clock time of:

| Column | What is timed |
|---|---|
| run of 1 scenario | `slicetest --config <app> scenarios/polls.scenario.yaml -t "投票を作るとDBに保存され、Slackに通知される（YAML）"`: checking a change by running the one scenario about it. Includes Vitest's start, `app.build`, the app's start and the teardown. |
| session start | `slicetest session start` until it returns (the app is ready). Paid once per session. |
| session request | `slicetest session request POST /polls --json … --format json`, the same request as that scenario, against the running session. Includes the CLI's own Node start and the report. |
| edit + request | A new modification time on the app's source file (`node-api/server.mjs`, `python-api/server.py`, `PollsController.java`), then `session request GET /health`: the session sees the change, runs `app.build` (Spring: `mvn package`), restarts the app and sends the request. |

## Setup measured (2026-12-01)

| | |
|---|---|
| Machine | A Claude Code on the web cloud container: Intel Xeon @ 2.30 GHz, 4 cores, 16 GiB, Linux 6.18 (x64), running as root |
| Load | Load average 0.76 at the start, 3.43 at the end (on 4 cores, from the measurement itself; nothing else heavy ran). |
| Database | `container`: Docker 29.9.3 (the daemon started by hand in the container; it isn't running there by default), `postgres:17-alpine` already pulled. `local`: PostgreSQL 16.15 from `/usr/lib/postgresql/16/bin`, not on `PATH`, run as the `postgres` user (`SLICETEST_DB_SERVER` chooses). |
| Versions | slicetest 0.10.0 built from commit `406b62c` (the raw file says `uncommittedChanges: true`: only this directory was uncommitted), Node 22.23.5, Vitest 5.0.2, Python 3.13.18 with psycopg 3.3.9, OpenJDK 21.0.13.1, Maven 3.9.11, Spring Boot as in `../spring-boot-api` |
| Reuse | `CI` unset, so `db.reuse` is on, as on a developer's or an agent's machine: the server and the migrated template stay between runs. |
| Warm | One untimed run of the scenario first for each app and database, so the template and Spring's jar exist; Maven's repository already filled. **Image pulls, dependency downloads and the first migration are not measured.** |
| n | 5 runs, 3 session starts, 20 requests and 3 edits per row, one after another. |

## Results

Wall-clock milliseconds, median (min – max). n is small and the machine is one cloud container: read these as ranges.

| App / database | run of 1 scenario | session start | session request | edit + request |
|---|---|---|---|---|
| Node / container | 1596 (1499 – 1643) | 1392 (1376 – 1496) | 139 (130 – 167) | 251 (203 – 263) |
| Node / local | 1145 (1038 – 1196) | 1102 (966 – 1185) | 128 (121 – 148) | 184 (181 – 187) |
| Python / container | 1618 (1455 – 1634) | 1476 (1474 – 1596) | 138 (134 – 188) | 286 (232 – 291) |
| Python / local | 1281 (1213 – 1372) | 1175 (1092 – 1395) | 135 (130 – 148) | 292 (246 – 324) |
| Spring / container | 5806 (5339 – 6052) | 5898 (5107 – 6005) | 148 (137 – 477) | 5311 (4969 – 5693) |
| Spring / local | 6024 (5305 – 6464) | 5398 (5197 – 5915) | 141 (132 – 413) | 5255 (4936 – 5531) |

Every request answered 201 and every edit was followed by a restart (the script stops otherwise). Of a session request's time, the app's own answer was a few milliseconds (median 4–12 ms by the client's clock, in `requestServerMs`); the rest is the CLI's Node start, the database diff and the report. The Spring maximums (477 and 413 ms) are the first request after the start, where the app itself took 326 and 277 ms.

What the numbers say, and no more:

- A check by session request took about the same time on all three apps (medians 128–148 ms), where a run of one scenario took 1.0–1.6 s on Node and Python and 5.3–6.5 s on Spring, whose runs each include `mvn package` and the JVM's start (how the time splits between them wasn't measured).
- After an edit, the session pays that restart once (`edit + request`): 0.2–0.3 s on Node and Python, about 5 s on Spring, close to a run. The saving on Spring is in the checks between edits (other requests, other inputs), not in the first one after an edit.
- `session start` costs about one run, once per session.
- With the database in a container, runs and starts on Node and Python took 0.3–0.45 s longer (medians) than on the installed PostgreSQL; why was not measured. Session requests barely differed. Runs with `CI` set (a new server and a migration each run) were not measured.
