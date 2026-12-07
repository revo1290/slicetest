# Stability: what slicetest keeps stable, and how that is checked

slicetest is at 0.x. This page says which parts of it a project can rely on across upgrades, what may change, and which tests stop an accidental break. For what each *check* catches, see [guarantees](guarantees.md); for support and release verification, see [Compatibility and releases](../README.md#compatibility-and-releases) in the README.

## What counts as public

Changing one of these without saying so in [CHANGELOG.md](../CHANGELOG.md) is a bug.

| Public | Where it is pinned |
|---|---|
| The values and types exported from `slicetest`, `slicetest/vitest` and `slicetest/yaml`, and the `exports` and `bin` entries of `package.json` | `test/repository/public-api.test.ts` compares the exports with a list, and `test/repository/package-types.test.ts` resolves the declarations without the optional peers |
| The keys of `slicetest.config.yaml` / `slicetest()` options (the top level and the app, db, stub, container, grpc and network sections), and `schema/config.schema.json` | `public-api.test.ts` pins those keys; `config-schema.test.ts` keeps the schema and `config.ts` in step |
| The step kinds and keys of `*.scenario.yaml`, and `schema/scenario.schema.json` | `public-api.test.ts` pins the step kinds; `schema-parity.test.ts` and `step-validation.test.ts` pin the keys and messages |
| The CLI's flags, its subcommands (`init`, `doctor`, `gen`, `list`, `import`, `record`, `session`, `mcp`) and its exit codes (`0` ok, `1` a failed run, check or command) | `public-api.test.ts` pins the flags; `test/package/cli-exit-dist.mjs` checks exit codes and output streams of built CLI invocations; `test/package/config-errors-dist.mjs` and `test/integration/coverage-gates.test.ts` cover other failures |
| The names, arguments and required arguments of the MCP tools (`session_start`, `session_request`, …) | `public-api.test.ts` |
| The matchers and the `{{…}}` placeholders (`{{app.port}}`, `{{db.url}}`, `{{stub.<name>}}`, …) | not pinned by a list; `test/unit/interpolate.test.ts` covers the placeholder syntax |

### CLI exit codes

| Code | When |
|---|---|
| `0` | The suite passed or the command completed successfully, for example `--help` or `--version`. |
| `1` | A scenario or coverage check failed, or the command could not proceed, for example because an option is unknown or a required config or argument is missing. For the invalid invocations covered by `cli-exit-dist.mjs`, the diagnostic goes to stderr and stdout stays empty. |

## What is not

- Anything under `dist/` that is not reached through the three entry points. Import from the package, not from `slicetest/dist/...`.
- The wording of messages, the layout of reports, diagrams and timelines, and the order of lines in them. A message that says what to fix keeps saying so; its text may be improved.
- The exact shape of `trace()` output and of a saved recording, beyond what its [guarantees](guarantees.md) section says. Treat snapshot diffs after an upgrade as changes to review, not as breakage.
- Defaults that follow the ecosystem: the database image (`postgres:19-alpine`, `mysql:9.7`), the peer ranges and the Node.js and Vitest versions in the CI table. They change in a minor version and the changelog says so.
- Files slicetest writes under `node_modules/.cache/slicetest/` (the session file, the last-failed list).

## Versioning

Before 1.0, a patch version (`0.N.P`) only fixes bugs and never removes or renames anything listed above. A minor version (`0.N.0`) may. The changelog entry for a version that can make a passing suite fail says so up front, in a bold lead-in such as:

- **Breaking:** a key, flag, export or tool was removed or renamed, or a supported runtime was dropped.
- **Tightens an existing check:** something that passed before now fails.
- **Changes existing output:** a snapshot or a parsed report changes.
- **Raises peer minimums:** a supported Node.js, Vitest, driver or database version is dropped.
- **Changes the default …:** an unconfigured project behaves differently.

## Deprecation

A public name is not removed in the minor version that deprecates it. The deprecating version keeps the old name working, prints one warning that names its replacement, and lists the removal in the changelog; the name is removed no sooner than the next minor version. A security fix may skip this and says why in its changelog entry and advisory.

## Adding to the public surface

A new export, type, config key, step kind, CLI flag or MCP tool (or a new argument of one) makes `public-api.test.ts` fail until it is added to the list there. That is the reminder to also update the schema, the README and the changelog. A removal fails the same test with a message pointing here.

## What the guard does not catch

`public-api.test.ts` compares names. It does not catch:

- A changed shape: a type that gained a required property, a function whose parameters changed, a config value that now takes other values.
- Nested config keys such as `db.migrate.*`, `app.ready.*`, `redact.*` and the keys of `openapi`, and the keys inside a step. The schema tests (`config-schema.test.ts`, `schema-parity.test.ts`) keep those in step with the code, but nothing pins them against removal.
- A subcommand that is removed, or the flags a `session` subcommand takes.
- A behavior change behind an unchanged name. Only the changelog, and review of it, covers that.

## Upgrading

1. Read the changelog entries between your version and the new one.
2. Run `npx slicetest doctor`.
3. Run your suite and review any snapshot diffs before updating the snapshots.

## When something does break

Open a [bug report](https://github.com/revo1290/slicetest/issues/new/choose) with the version you came from and the one you went to. A change that broke a project without a changelog entry is treated as a bug, fixed in a patch version, and the missing entry is added.
