# Stability: what slicetest keeps stable, and how that is checked

slicetest is at 0.x. This page says which parts of it a project can rely on across upgrades, what may change, and which tests stop an accidental break. For what each *check* catches, see [guarantees](guarantees.md); for support and release verification, see [Compatibility and releases](../README.md#compatibility-and-releases) in the README.

## What counts as public

Changing one of these without saying so in [CHANGELOG.md](../CHANGELOG.md) is a bug.

| Public | Where it is pinned |
|---|---|
| The values and types exported from `slicetest`, `slicetest/vitest`, `slicetest/yaml` and `slicetest/browser`, and the `exports` and `bin` entries of `package.json` | `test/repository/public-api.test.ts` compares the exports with a list, `test/repository/public-api-shape.test.ts` pins their declarations (shapes, not only names), and `test/repository/package-types.test.ts` resolves the declarations without the optional peers (`slicetest/browser` may name Playwright, which it is for; the other entry points may not) |
| The keys of `slicetest.config.yaml` / `slicetest()` options, nested ones included (`db.migrate.*`, `app.ready.*`, `redact.*`), and `schema/config.schema.json` | `public-api.test.ts` pins the top-level and section keys; `public-api-shape.test.ts` pins every key path of the schema with what is required and the values an `enum` allows; `config-schema.test.ts` keeps the schema and `config.ts` in step: for every object the schema describes, it checks that a run and the schema accept the same keys and both reject one they don't list, and that [the configuration reference](configuration.md#configuration-reference) and the config summary of `slicetest --help` name every key |
| The step kinds and keys of `*.scenario.yaml`, and `schema/scenario.schema.json` | `public-api.test.ts` pins the step kinds; `public-api-shape.test.ts` pins every key path of the schema, the keys inside a step included; `schema-parity.test.ts` and `step-validation.test.ts` pin the keys and messages |
| The CLI's flags, its subcommands (`init`, `doctor`, `gen`, `list`, `import`, `record`, `session`, `mcp`), the commands and flags of `session`, and its exit codes (`0` ok, `1` a failed run, check or command) | `public-api.test.ts` pins the flags; `test/package/cli-exit-dist.mjs` checks exit codes and output streams of built CLI invocations, and the subcommands and `session` commands and flags `--help` lists; `test/package/config-errors-dist.mjs` and `test/integration/coverage-gates.test.ts` cover other failures |
| The names, arguments and required arguments of the MCP tools (`session_start`, `session_request`, …) | `public-api.test.ts` |
| The JSON of `slicetest session --format json`, the MCP tools' `format: "json"` and `slicetest list --json`, described by `schema/session-output.schema.json` and `schema/list-output.schema.json` | `test/integration/mcp.test.ts` and `test/package/session-dist.mjs` check every session command's answer against its schema, `test/unit/list.test.ts` the list; the schemas reject keys they don't list, and `public-api-shape.test.ts` pins their key paths (`output-keys.txt`) |
| The matchers and the `{{…}}` placeholders (`{{app.port}}`, `{{db.url}}`, `{{stub.<name>}}`, …) | the matchers are covered by the matcher tests and, as types, by `public-api-shape.test.ts`. `test/unit/placeholders.test.ts` pins the `db.*` names, the built-ins and `{{env.NAME}}`, and `interpolate.test.ts` the syntax; `app.*` (`{{app.port}}`, `{{app.url}}`), `stub.*`, `mail.*`, `auth.*`, `service.*` and `container.*` are set by the runtime and used by the integration fixtures, not listed |

### JSON for tools

Each of these outputs starts with `"schemaVersion": 1`. A tool should check it before reading the rest.

- Within one `schemaVersion`, a key may be added, and a key that is optional in the schema may be missing. A key is not removed or renamed, and its type doesn't change.
- A removal, a rename or a change of type raises `schemaVersion`, follows the same versioning as the rest of this page, and is listed in the changelog as **Breaking**.
- The text these commands print without `--format json` is for people, and may change like any other message.

### CLI exit codes

| Code | When |
|---|---|
| `0` | The suite passed or the command completed successfully, for example `--help` or `--version`. |
| `1` | A scenario or coverage check failed, or the command could not proceed, for example because an option is unknown or a required config or argument is missing. For the invalid invocations covered by `cli-exit-dist.mjs`, the diagnostic goes to stderr and stdout stays empty. |

## What is not

- Anything under `dist/` that is not reached through the three entry points. Import from the package, not from `slicetest/dist/...`.
- The wording of messages, the layout of reports, diagrams and timelines, and the order of lines in them. A message that says what to fix keeps saying so; its text may be improved.
- The exact shape of `trace()` output and of a saved recording, beyond what its [guarantees](guarantees.md) section says. Treat snapshot diffs after an upgrade as changes to review, not as breakage.
- Defaults that follow the ecosystem: the database image (`postgres:19-alpine`, `mysql:9.7`, `mcr.microsoft.com/mssql/server:2025-latest`), the peer ranges and the Node.js and Vitest versions in the CI table. They change in a minor version and the changelog says so.
- Files slicetest writes under `node_modules/.cache/slicetest/` (the session file, the last-failed list), and the `data/` records under a `--report` directory. The HTML report is for people; read the page, not the files behind it.

## Versioning

Before 1.0, a patch version (`0.N.P`) only fixes bugs and never removes or renames anything listed above. A minor version (`0.N.0`) may. The changelog entry for a version that can make a passing suite fail says so up front, in a bold lead-in such as:

- **Breaking:** a key, flag, export or tool was removed or renamed, or a supported runtime was dropped.
- **Tightens an existing check:** something that passed before now fails.
- **Changes existing output:** a snapshot or a parsed report changes.
- **Raises peer minimums:** a supported Node.js, Vitest, driver or database version is dropped.
- **Changes the default …:** an unconfigured project behaves differently.

## Deprecation

A public name is not removed in the minor version that deprecates it. The deprecating version keeps the old name working, prints one warning that names its replacement, and lists the removal in the changelog; the name is removed no sooner than the next minor version. A security fix may skip this and says why in its changelog entry and advisory.

For a config key this is built in. A renamed key is listed in `RENAMED_KEYS` (`src/config/renamed-keys.ts`) and stays in `schema/config.schema.json` with `"deprecated": true`, which editors show struck through. A config that still uses the old name works as if it used the new one. Each run prints one line on stderr for each old key, with the file and both keys, for example `slicetest: slicetest.config.yaml: stubs.slack.spec is deprecated since 0.13.0; rename it to stubs.slack.openapi. …`. Setting both the old and the new name is an error that says which to keep. `test/repository/config-schema.test.ts` fails if a listed key is missing from the schema or isn't marked deprecated there. No key has been renamed yet.

## Adding to the public surface

A new export, type, config key, step kind, CLI flag or MCP tool (or a new argument of one) makes `public-api.test.ts` fail until it is added to the list there. That is the reminder to also update the schema, the README and the changelog. A removal fails the same test with a message pointing here.

### Changing a shape

`public-api-shape.test.ts` keeps the declarations of the three entry points, and every key path of the two schemas, in `test/repository/api/`. A change to what a public type, class or function looks like, or to a key's `required` or `enum`, fails it with the lines that differ. Decide first whether it can break a project that upgrades: a property that became required, a parameter that was added without a default, a union that lost a member or a value an `enum` dropped can. Then keep the old shape, or deprecate it (see above). When the change is intended, regenerate the files and commit them with the change, so the diff is reviewed with it:

```sh
UPDATE_API=1 npx vitest run --project repository public-api-shape
```

## What the guard does not catch

Names and shapes are pinned; behavior is not. These are not caught:

- A behavior change behind an unchanged name or shape: what a step does, what a matcher accepts, what a default value is. Only the changelog, and review of it, covers that.
- The type of something a declaration leaves implicit, such as a function typed `any`, or a type that lives in a dependency (`vitest`, `mysql2`): the guard stops at the package's own declarations.
- The runtime-set placeholders `app.*`, `stub.*`, `mail.*`, `auth.*`, `service.*` and `container.*`; the integration fixtures use them, and a rename fails those fixtures, but no list names them.
- The flags a `slicetest <subcommand>` other than `session` takes: they are listed in `--help`, and only `session`'s are pinned.
- The value types inside a JSON output where the schema leaves them open: a row's columns, a response's `json`, a gRPC reply's messages. Those are what the app and the database returned.

## Upgrading

1. Read the changelog entries between your version and the new one.
2. Run `npx slicetest doctor`.
3. Run your suite and review any snapshot diffs before updating the snapshots.

## When something does break

Open a [bug report](https://github.com/revo1290/slicetest/issues/new/choose) with the version you came from and the one you went to. A change that broke a project without a changelog entry is treated as a bug, fixed in a patch version, and the missing entry is added.
