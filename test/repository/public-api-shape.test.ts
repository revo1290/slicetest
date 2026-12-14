// What public-api.test.ts can't see: a type that gained a required property, a function whose parameters changed.
// The declarations the entry points expose are pinned in test/repository/api/*.txt; see docs/stability.md.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { describeEntry, schemaKeyPaths, stripComments, topLevelStatements } from "../support/api-shape.js";
import { repoRoot } from "../support/paths.js";

const SNAPSHOTS = path.join(repoRoot, "test/repository/api");
const ENTRIES = [
  ["slicetest", "index"],
  ["slicetest/vitest", "vitest"],
  ["slicetest/yaml", "yaml"],
  ["slicetest/browser", "browser"],
] as const;

/** The lines that differ, so the failure names the declaration that changed instead of printing both files. */
function changes(expected: string, actual: string) {
  const had = new Set(expected.split("\n"));
  const has = new Set(actual.split("\n"));
  const removed = expected.split("\n").filter((l) => l.trim() && !has.has(l));
  const added = actual.split("\n").filter((l) => l.trim() && !had.has(l));
  const show = (sign: string, lines: string[]) => lines.slice(0, 25).map((l) => `${sign} ${l}`).concat(lines.length > 25 ? [`${sign} … and ${lines.length - 25} more`] : []);
  return [...show("-", removed), ...show("+", added)].join("\n");
}

/** Compares `actual` with the pinned file, or writes it under UPDATE_API=1. */
function pin(file: string, actual: string, what: string, consequence: string) {
  const pinned = path.join(SNAPSHOTS, file);
  if (process.env.UPDATE_API) {
    mkdirSync(SNAPSHOTS, { recursive: true });
    writeFileSync(pinned, actual);
    return;
  }
  expect(existsSync(pinned), `${path.relative(repoRoot, pinned)} is missing: run UPDATE_API=1 npx vitest run --project repository public-api-shape`).toBe(true);
  // A Windows checkout may have turned the file's line feeds into CRLF.
  const expected = readFileSync(pinned, "utf8").replace(/\r\n/g, "\n");
  expect(
    actual === expected,
    [
      `${what} changed:`,
      changes(expected, actual),
      "",
      consequence,
      `If the change is intended, run UPDATE_API=1 npx vitest run --project repository public-api-shape and commit ${path.relative(repoRoot, pinned)}.`,
    ].join("\n"),
  ).toBe(true);
}

describe("the declarations of the package entry points", () => {
  let out = "";
  beforeAll(async () => {
    out = await mkdtemp(path.join(os.tmpdir(), "slicetest-api-shape-"));
    const tsc = path.join(repoRoot, "node_modules/typescript/bin/tsc");
    // Vitest 4 conflicts with the source types and tsc exits non-zero, but still emits declarations.
    spawnSync(process.execPath, [tsc, "-p", "tsconfig.build.json", "--emitDeclarationOnly", "--outDir", out], { cwd: repoRoot, encoding: "utf8" });
  }, 120_000);
  afterAll(() => rm(out, { recursive: true, force: true }));

  test.each(ENTRIES)("%s keeps the pinned shapes", (entry, file) => {
    pin(
      `${file}.txt`,
      describeEntry(out, `${file}.d.ts`),
      `The declarations "${entry}" exposes`,
      "A removed or narrowed declaration, a new required property or parameter, or a changed type breaks projects that upgrade (docs/stability.md):\nkeep it, or deprecate it first. An addition that is meant to be public needs a CHANGELOG line.",
    );
  });
});

// public-api.test.ts pins the top-level keys; the nested ones (db.migrate.*, app.ready.*, the keys inside a step)
// are in the schemas, which config-schema.test.ts and schema-parity.test.ts keep in step with the parser.
test.each([
  ["config.schema.json", "config-keys.txt", "slicetest.config.yaml / slicetest() options"],
  ["scenario.schema.json", "scenario-keys.txt", "*.scenario.yaml"],
] as const)("%s: every key a %s file accepts, with what is required and the values an enum allows", (schemaFile, pinned, what) => {
  const schema = JSON.parse(readFileSync(path.join(repoRoot, "schema", schemaFile), "utf8"));
  pin(
    pinned,
    `${schemaKeyPaths(schema).join("\n")}\n`,
    `The keys of ${what}`,
    "A key that is no longer accepted, a newly required key or a dropped enum value fails files that passed before (docs/stability.md).\nAn added key needs the parser, the README and a CHANGELOG line, which schema-parity.test.ts checks for the parser.",
  );
});

// What tools parse. A key that goes or changes type there raises schemaVersion (src/reporting/machine-output.ts).
test("list-output.schema.json and every command of session-output.schema.json keep their keys", () => {
  const read = (file: string) => JSON.parse(readFileSync(path.join(repoRoot, "schema", file), "utf8"));
  const list = read("list-output.schema.json");
  const session = read("session-output.schema.json");
  const commands = session.anyOf.map((r: { $ref: string }) => r.$ref.replace("#/$defs/", "")) as string[];
  const lines = [
    ...schemaKeyPaths(list).map((l) => `list ${l}`),
    ...commands.flatMap((c) => schemaKeyPaths({ ...session, anyOf: undefined, ...session.$defs[c] }).map((l) => `session ${c} ${l}`)),
  ];
  pin(
    "output-keys.txt",
    `${lines.join("\n")}\n`,
    "The JSON of list --json, session --format json and the MCP tools' format: json",
    "Tools and agents parse these. A removed or renamed key, or one that changed type, needs OUTPUT_SCHEMA_VERSION raised and a CHANGELOG line (docs/stability.md); an added key needs the schema and a CHANGELOG line.",
  );
});

describe("reading emitted declarations", () => {
  test("comments go, strings stay", () => {
    expect(stripComments('a /* x */ b // y\nc: "**/*.yaml" /** z */;')).toBe('a  b \nc: "**/*.yaml" ;');
  });

  test("statements start at column 0 and take their indented body and closing brace", () => {
    const source = ["import type { A } from './a.js';", "/** doc */", "export interface B {", "    a: A;", "}", "export declare const c: number;"].join("\n");
    expect(topLevelStatements(source)).toEqual(["import type { A } from './a.js';", "export interface B {\n    a: A;\n}", "export declare const c: number;"]);
  });
});
