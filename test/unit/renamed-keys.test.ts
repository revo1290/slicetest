import { afterEach, expect, test, vi } from "vitest";
import { parseConfigText } from "../../src/config/config-file.js";
import { resolveOptions } from "../../src/config/config.js";
import { RENAMED_KEYS, renameKeys, type RenamedKey } from "../../src/config/renamed-keys.js";

const renames: RenamedKey[] = [
  { from: "db.migrations", to: "db.migrate", since: "0.13.0" },
  { from: "stubs.*.spec", to: "stubs.*.openapi", since: "0.13.0" },
  { from: "services.*.wait", to: "services.*.ready", since: "0.13.0" },
];

afterEach(() => {
  vi.restoreAllMocks();
});

test("an old key is moved to its new name, with a warning that names the file, both keys and the version", () => {
  const { options, warnings } = renameKeys({ app: { command: "x" }, db: { migrations: { sql: "a.sql" } } }, "slicetest.config.yaml", renames);
  expect(options).toEqual({ app: { command: "x" }, db: { migrate: { sql: "a.sql" } } });
  expect(warnings).toEqual(["slicetest: slicetest.config.yaml: db.migrations is deprecated since 0.13.0; rename it to db.migrate. It still works until a later minor version removes it."]);
});

test("keys under every entry of a list or a map are renamed, and named by the entry", () => {
  const { options, warnings } = renameKeys(
    { app: { command: "x" }, stubs: ["plain", { name: "slack", spec: "slack.yaml" }], services: { worker: { command: "w", wait: { log: "up" } } } },
    "c.yaml",
    renames,
  );
  expect(options).toEqual({ app: { command: "x" }, stubs: ["plain", { name: "slack", openapi: "slack.yaml" }], services: { worker: { command: "w", ready: { log: "up" } } } });
  expect(warnings.map((w) => w.split(" is deprecated")[0])).toEqual(["slicetest: c.yaml: stubs.slack.spec", "slicetest: c.yaml: services.worker.wait"]);
});

test("setting both the old and the new name is an error that says which to keep", () => {
  expect(() => renameKeys({ db: { migrations: { sql: "a" }, migrate: { sql: "b" } } }, "c.yaml", renames)).toThrow(
    "slicetest: invalid config: c.yaml sets both db.migrations and db.migrate; db.migrations is the old name (deprecated since 0.13.0), keep only db.migrate",
  );
});

test("options without old keys come back as they were, and the caller's object isn't changed", () => {
  const given = { app: { command: "x" }, db: { migrations: { sql: "a" } } };
  expect(renameKeys({ app: { command: "x" } }, "c.yaml", renames)).toEqual({ options: { app: { command: "x" } }, warnings: [] });
  renameKeys(given, "c.yaml", renames);
  expect(given.db).toEqual({ migrations: { sql: "a" } });
});

test("resolveOptions prints each deprecation once per process, on stderr, naming where the options came from", () => {
  const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const opts = { app: { command: "x" }, db: { migrations: { sql: "a.sql" } } };
  const resolved = resolveOptions(opts as never, "/p", "conf/slicetest.config.yaml", renames);
  resolveOptions(opts as never, "/p", "conf/slicetest.config.yaml", renames);
  expect(resolved.db.migrate).toEqual({ sql: "a.sql" });
  expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringMatching(/^slicetest: conf\/slicetest\.config\.yaml: db\.migrations is deprecated since 0\.13\.0; rename it to db\.migrate\..*\n$/)]);
});

test("a config file is read under the current names, and the warning names the file", () => {
  const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const opts = parseConfigText("app: { command: x }\nstubs:\n  - name: slack\n    spec: slack.yaml\n", "/p/other.config.yaml", renames);
  expect(opts).toEqual({ app: { command: "x" }, stubs: [{ name: "slack", openapi: "slack.yaml" }] });
  expect(String(warn.mock.calls[0]?.[0])).toMatch(/^slicetest: \/p\/other\.config\.yaml: stubs\.slack\.spec is deprecated since 0\.13\.0; rename it to stubs\.slack\.openapi\./);
});

test("each entry renames a key within the same parent, from a key that isn't also current", () => {
  for (const r of RENAMED_KEYS) {
    expect(r.from.split(".").slice(0, -1), `${r.from} → ${r.to}`).toEqual(r.to.split(".").slice(0, -1));
    expect(RENAMED_KEYS.some((o) => o.to === r.from), `${r.from} is both an old and a new name`).toBe(false);
    expect(r.since, r.from).toMatch(/^\d+\.\d+\.\d+$/);
  }
});
