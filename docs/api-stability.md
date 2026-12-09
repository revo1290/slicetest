# Public API and release lifecycle

[The stability reference](stability.md) lists the public entry points, types, YAML and configuration schemas, CLI and MCP interfaces, versioned JSON output, and the checks that run in CI. It also describes the boundaries of that promise and the deprecation process. Use documented CLI flags, configuration keys and environment variables such as `SLICETEST_DATABASE_URL`, `SLICETEST_DB_SERVER`, `SLICETEST_RECORD` and `SLICETEST_TAGS` as the integration surface. The cache files and raw HTML report inputs under `data/` are internal. The exported `trace.json` identifies its version using `schemaVersion`.

## Starting with 1.0

- A patch release delivers compatible fixes. A minor release may add compatible behavior or mark a public interface deprecated. An incompatible change to a published interface requires a major release, subject to the [security exception](stability.md#deprecation).
- A deprecated public interface remains available for at least one minor release. The notice names the replacement or migration path. Deprecated public interfaces can be removed in a subsequent major release.
- The latest minor series of the current major receives security fixes. Before publishing another major, announce the support end date and upgrade instructions for the previous major in the release notes. An overlap period can be announced for that transition. The [security policy](../SECURITY.md) lists currently supported releases.

The [1.0 readiness checklist](https://github.com/revo1290/slicetest/issues/17) tracks the prerequisites. The maintainer publishes the release after those checks pass.
