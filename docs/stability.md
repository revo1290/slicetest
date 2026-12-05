# Stability and compatibility

What you can rely on when you upgrade slicetest, what can change without notice, and how a change that can break a passing suite is announced. The version rules are the ones in the README's [Compatibility and releases](../README.md#compatibility-and-releases); this page says which surfaces they apply to, and which test holds each one in place.

## Version numbers

Before 1.0, a minor version (`0.N.0`) may change behavior or configuration, and a patch version (`0.N.P`) only fixes bugs. Pin the minor (`"slicetest": "~0.12.0"`) and upgrade on purpose. The [1.0 planning issue](https://github.com/revo1290/slicetest/issues/17) tracks what 1.x will promise.

## What is the public API

A change to anything in this table is listed in [CHANGELOG.md](../CHANGELOG.md), and one that can make a passing suite fail is marked as described [below](#how-a-breaking-change-is-announced).

| Surface | What is covered | Held in place by |
|---|---|---|
| Package entry points | The names exported by `slicetest`, `slicetest/vitest` and `slicetest/yaml`, values and types. Nothing else can be imported: `exports` in `package.json` lists only these three, so a path into `dist/` is not API. | `test/repository/public-api.test.ts` lists every name; adding, removing or renaming one fails it until the list and the changelog are updated. `test/repository/package-types.test.ts` checks that the declarations resolve without the optional peers. |
| Config keys | The keys of `slicetest.config.yaml` and of the Vitest plugin's options, as `schema/config.schema.json` lists them. An unknown key is an error that names it. | `test/repository/config-schema.test.ts`, `test/repository/schema.test.ts` |
| YAML scenario keys | The keys of every step kind, as `schema/scenario.schema.json` lists them. The parser and the schema accept exactly the same keys, and an unknown key is an error that names the file and line. | `test/repository/schema-parity.test.ts`, `test/unit/step-validation.test.ts` |
| Command line | The commands and options in `npx slicetest --help`, and the exit codes below. | `test/package/cli-exit-dist.mjs` (part of `npm run test:dist`, so also on macOS and Windows) |
| MCP server | The `session_*` tool names, their arguments and the `--sql` modes. | `test/package/mcp-dist.mjs`, `test/integration/mcp-guard.test.ts` |
| Matchers | The matchers `slicetest` registers (`toHaveStatus`, `toHaveRow`, …) and their types. | `npm run test:dist` type-checks the examples against the built package. |
| Supported runtimes | The Node.js and Vitest ranges, and the database versions CI covers. Raising a minimum is a breaking change, announced as one. | The [CI matrix](../README.md#compatibility-and-releases), `test/repository/workflows.test.ts` |

### Exit codes

| Code | When |
|---|---|
| `0` | The run passed, or the command did what it was asked (`--version`, `--help`, `list`, `gen`, `doctor` with nothing to fix). |
| `1` | A scenario failed, a coverage threshold was missed, `doctor` found something to fix, `list` found a scenario file it can't parse, or the command was misused: an unknown option, a missing config, a missing argument. The reason is on stderr, and stdout stays empty for a misuse, so a pipe never takes an error for a result. |

## What is not covered

These can change in any release, a patch included. Don't parse them or pin them in a test of your own.

- **The wording of messages**: failure output, `doctor`, session and MCP reports, CI annotations. Read `slicetest list --json` for the list of scenarios; use the process's exit code, not its text.
- **Diagrams and timelines** (`--diagrams`, the timeline in a failure), and which stub calls the failure output lists.
- **Files under `node_modules/.cache/slicetest/`**: `session.json`, `session.log`, the last-failed history. Use `slicetest session` to talk to a session.
- **The defaults of things slicetest starts for you**: the database image (`db.image`) and the port a server gets. Set `db.image` if your suite needs a particular server.
- **Undocumented behavior.** If the README or a page under `docs/` doesn't say it, a test of the repository may pin it, but it isn't a promise.

One thing looks like output but is kept in users' files: the `trace()` snapshot. A change that makes an existing snapshot differ is announced (see **Changes existing output** below), as the redaction in 0.12.0 was.

## How a breaking change is announced

The changelog entry for a change that can make a passing suite fail starts with a bold label like these. Search the versions between yours and the new one for `**Breaking`, `**Raises`, `**Changes` before you upgrade:

| Label | Means |
|---|---|
| **Breaking** | A supported runtime, a key or a command was removed or changed meaning. |
| **Raises peer minimums:** | The minimum Node.js, Vitest or optional peer (`mysql2`, `protobufjs`, …) is higher. |
| **Changes existing output:** | A snapshot, recording or saved file holds different text than before and needs regenerating. |
| **Changes the default …** | A default that a project may rely on is different (the database image, for example). |
| **Changes MCP use:** | A tool, an argument or a limit of the MCP server changed. |

slicetest has no deprecation warnings for config or YAML keys: a key that is removed stops working in that release, and the error names it (an unknown key is always an error). A check that gets stricter can fail a suite that passed, and the entry says what it now rejects.

## Upgrading

1. Read the changelog entries between your version and the new one, looking for the labels above.
2. Run `npx slicetest doctor`.
3. Run the suite. Review snapshot diffs by hand instead of running `-u`.
4. If something broke that the changelog didn't announce, [open an issue](https://github.com/revo1290/slicetest/issues/new/choose) with both versions and the smallest config and scenario that show it. A change that breaks a surface in the table above without being announced is a bug.

## For contributors

A change to a public name, key or exit code comes with its changelog entry (and the label, where it applies) in the same pull request, and with the test above that holds it. `public-api.test.ts` lists the exported names once; add the name there on purpose, as part of the feature. See [AGENTS.md](../AGENTS.md).
