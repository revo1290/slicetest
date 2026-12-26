# Using a coding agent

[Documentation](README.md) · [README](../README.md)

A coding agent that changes a backend can run the change and read what happened. The loop is [`npx slicetest session`](cli.md#try-a-change-against-the-running-app-npx-slicetest-session):

1. `session start` once; the app, database and stubs keep running (no Docker needed where PostgreSQL is installed).
2. `session request POST /polls --json '…'` and read the whole report: the response, the rows written, the stub calls, the SQL, the app's output. A stray row in another table, a service called twice or `×20` on one query shape is visible there before any test is written.
3. Fix the code and send the request again: the session restarts the app on its own when the source changes.
4. `session save <name>`, review the expectations against the requirement, and run `npx slicetest <name>`.
5. `npx slicetest <name> --mutate` lists the bugs the new scenario wouldn't notice, each with the check to add. Take the expected values from the requirement, not from the suggestion.

The checks come from outside the app, so an agent can't pass them by mocking the app's internals. They don't say whether the expected values are right, though: [what a report shows and doesn't](guarantees.md#slicetest-session-reports).

[`examples/agent-loop`](../examples/agent-loop/README.md) runs that loop on a mistaken change (a stray vote and a second Slack call) and measures one check by a session request against one by a run, for the Node, Python and Spring apps, with Docker and without.

**Skill.** [`.claude/skills/slicetest-write-tests`](../.claude/skills/slicetest-write-tests/SKILL.md) teaches Claude Code (or any agent that reads skills) the session loop and how to write scenarios. Copy it into your project's `.claude/skills/`. A CLI and a skill cost an agent fewer tokens than an MCP server's tool definitions, so they are the main way to use slicetest from an agent.

**MCP.** `npx slicetest mcp` serves the same commands as MCP tools over stdio: `session_start`, `session_request`, `session_stub`, `session_make`, `session_db`, `session_reset`, `session_save`, `session_status` and `session_stop`. They run the same code as the CLI and return the same text (`format: "json"` for structured data, the same JSON as `--format json`). It needs the MCP SDK, an optional peer dependency:

```sh
npm i -D @modelcontextprotocol/sdk
claude mcp add slicetest -- npx slicetest mcp                  # Claude Code, from the project's directory
claude mcp add slicetest -- npx slicetest mcp --config api/slicetest.config.yaml
```

Clients configured with JSON take `{ "mcpServers": { "slicetest": { "command": "npx", "args": ["slicetest", "mcp"] } } }`. The server finds `slicetest.config.yaml` in the directory the client starts it in, or `--config`. MCP clients may start a server with only a few of their environment variables (the SDK's own client passes `PATH`, `HOME` and a handful more), so give `SLICETEST_DB_SERVER`, `SLICETEST_DATABASE_URL` and the like in the client's `env` setting (`claude mcp add -e SLICETEST_DB_SERVER=local slicetest -- npx slicetest mcp`), or put them in the config (`db.server`, `db.url`).

The server treats its caller as less trusted than the person at the terminal:

- `session_db`'s `sql` runs **one read-only query** (`SELECT`, `WITH`, `EXPLAIN`, `SHOW`, …) in a transaction the database keeps read-only, on Postgres as a role that may only read. `slicetest mcp --sql off` takes raw SQL away; `--sql write` lets it write.
- `session_save` writes only a `*.scenario.yaml` inside the project (links followed). The CLI's `--out` writes anywhere.
- Arguments are checked against each tool's schema, and a call with an unknown or mistyped one is refused.
- Reports are [redacted](configuration.md#secrets-in-output-redact), a table is returned 100 rows at a time unless `limit` says otherwise, and an answer over 40,000 characters is cut in the middle.
- Tools carry MCP's `readOnlyHint` / `destructiveHint` annotations, so a client can ask before the ones that change something.

These limit the server's own tools, not the project: the app, its `build` and migration commands run as you, and what the app, stubs and rows say reaches the agent as text it should treat as data. See the [security model](security-model.md#the-mcp-server).

Contributors: see [`AGENTS.md`](../AGENTS.md).
