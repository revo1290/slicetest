// The parser is asked what it allows (every unknown-key error lists it) and the answer is compared
// with the schema, so a key added to only one fails here whatever shape the parser's code takes.
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { parseScenarioFile } from "../../src/scenario-yaml/parse.js";
import { repoRoot } from "../support/paths.js";

type Schema = { properties?: Record<string, Schema>; items?: Schema; additionalProperties?: Schema | boolean; oneOf?: Schema[]; required?: string[] };
const schema = JSON.parse(readFileSync(path.join(repoRoot, "schema/scenario.schema.json"), "utf8")) as Schema & { $defs: { step: { oneOf: Schema[] } } };

const document = (step: string) => `scenarios:\n  - name: a\n    steps:\n      - ${step}\n`;

/** The keys the parser says it allows, taken from the unknown-key error that `text` provokes. */
function allowedBy(text: string): string[] {
  let message: string;
  try {
    parseScenarioFile(text, "s.scenario.yaml");
  } catch (e) {
    message = (e as Error).message;
    const listed = /\((?:allowed: |expected )(.*)\)$/.exec(message);
    if (!listed) throw new Error(`no list of keys in: ${message}`);
    return listed[1]!.split(", ").sort();
  }
  throw new Error(`was not rejected: ${text}`);
}
const stepAllows = (step: string) => allowedBy(document(step));
const keysOf = (node: Schema | undefined) => Object.keys(node?.properties ?? {}).sort();
const union = (...lists: string[][]) => [...new Set(lists.flat())].sort();

const alts = schema.$defs.step.oneOf;
const altFor = (kind: string) => alts.find((a) => a.required?.[0] === kind)!;

// `{ name: x }` is a step of no kind; the error lists them.
const kinds = /a step needs one of: (.*)$/.exec(
  (() => {
    try {
      parseScenarioFile(document(`{ name: x }`), "s.scenario.yaml");
    } catch (e) {
      return (e as Error).message;
    }
    return "";
  })(),
)![1]!.split(", ");

test("the schema has a step for every kind the parser has, and no other", () => {
  expect(alts.map((a) => a.required![0]!).sort()).toEqual([...kinds].sort());
});

test.each(kinds)("a %s step takes the same keys in the schema and the parser", (kind) => {
  const probe = kind === "submit" ? `{ submit: Go, __wat: 1 }` : `{ ${kind}: x, __wat: 1 }`;
  expect(keysOf(altFor(kind))).toEqual(stepAllows(probe));
});

const withExpect = kinds.filter((k) => altFor(k).properties?.expect);
test.each(withExpect)("the `expect` of a %s step takes the same keys in the schema and the parser", (kind) => {
  const step = kind === "submit" ? `submit: Go` : `${kind}: x`;
  expect(keysOf(altFor(kind).properties!.expect)).toEqual(stepAllows(`{ ${step}, expect: { __wat: 1 } }`));
});

test.each(["stub", "received"])("the `when` of a %s step takes the keys of an HTTP or a gRPC condition", (kind) => {
  const http = kind === "stub" ? `{ stub: x, on: GET /x, when: { __wat: 1 } }` : `{ received: x, call: GET /x, when: { __wat: 1 } }`;
  const grpc = `{ ${kind}: x, grpc: a.B/C, when: { __wat: 1 } }`;
  expect(keysOf(altFor(kind).properties!.when)).toEqual(union(stepAllows(http), stepAllows(grpc)));
});

test("the `reply` of a stub step takes the keys of an HTTP or a gRPC answer", () => {
  const http = stepAllows(`{ stub: x, on: GET /x, reply: { __wat: 1 } }`);
  const grpc = stepAllows(`{ stub: x, grpc: a.B/C, reply: { __wat: 1 } }`);
  expect(keysOf(altFor("stub").properties!.reply)).toEqual(union(http, grpc));
});

test("the `fail` of a gRPC stub step takes the same keys in the schema and the parser", () => {
  const fail = altFor("stub").properties!.fail as unknown as { $ref: string };
  expect(fail.$ref).toBe("#/$defs/grpcFail");
  const object = (schema.$defs as unknown as Record<string, Schema>).grpcFail!.oneOf!.find((s) => s.properties)!;
  expect(keysOf(object)).toEqual(stepAllows(`{ stub: x, grpc: a.B/C, fail: { __wat: 1 } }`));
});

test("the entries of an `order` step take the same keys in the schema and the parser", () => {
  const entry = altFor("order").properties!.order!.items!.oneOf!.find((s) => s.properties)!;
  expect(keysOf(entry)).toEqual(stepAllows(`{ order: [{ stub: s, call: POST /y, __wat: 1 }, "a POST /x"] }`));
});

test("the `webhook` of a request takes the same keys in the schema and the parser", () => {
  expect(keysOf(altFor("request").properties!.webhook)).toEqual(stepAllows(`{ request: POST /x, webhook: { __wat: 1 } }`));
});

test("the `mail` filter takes the same keys in the schema and the parser", () => {
  expect(keysOf(altFor("mail").properties!.mail)).toEqual(stepAllows(`{ mail: { __wat: 1 } }`));
});

test("the tables of a `changes` step take the same keys in the schema and the parser", () => {
  const table = altFor("changes").properties!.changes!.additionalProperties as Schema;
  expect(keysOf(table)).toEqual(stepAllows(`{ changes: { t: { __wat: 1 } } }`));
});

test("a multipart part takes the same keys in the schema and the parser", () => {
  const field = altFor("request").properties!.multipart!.additionalProperties as Schema;
  const part = field.oneOf![0]!.oneOf!.find((s) => s.properties)!;
  expect(keysOf(part)).toEqual(stepAllows(`{ request: POST /x, multipart: { a: { __wat: 1 } } }`));
});

test("a scenario, a definition and the file itself take the same keys in the schema and the parser", () => {
  const scenario = schema.properties!.scenarios!.items!;
  expect(keysOf(scenario)).toEqual(allowedBy(`scenarios:\n  - name: a\n    __wat: 1\n    steps: []\n`));
  const definition = (schema.properties!.define!.additionalProperties as Schema).oneOf!.find((s) => s.properties)!;
  expect(keysOf(definition)).toEqual(allowedBy(`define:\n  d: { __wat: 1 }\nscenarios:\n  - name: a\n    steps: []\n`));
  expect(keysOf(schema)).toEqual(allowedBy(`__wat: 1\nscenarios: []\n`));
});
