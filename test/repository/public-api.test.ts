import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { repoRoot } from "../support/paths.js";

// What a consumer can import. Adding a name is a feature; removing or renaming one is
// breaking (docs/stability.md): both go in CHANGELOG.md together with this list.
const PUBLIC_API: Record<string, { source: string; values: string[]; types: string[] }> = {
  slicetest: { source: "src/index.ts", values: ["mask", "normalizeSql", "scenario", "signWebhook", "sse"], types: ["App", "AuthOptions", "Changes", "ChangesOptions", "ChaosOptions", "ContainerOptions", "Db", "Dependency", "GraphQLCall", "GraphQLRouteBuilder", "GrpcAnswer", "GrpcAppOptions", "GrpcCall", "GrpcCallOptions", "GrpcChaosOptions", "GrpcClient", "GrpcMatchOptions", "GrpcResponder", "GrpcResponse", "GrpcRouteBuilder", "GrpcStatus", "GrpcStatusName", "HmacScheme", "HttpClient", "HttpResponse", "Issuer", "Mail", "MailFilter", "Mailbox", "MaskOptions", "MatchOptions", "OrderedCall", "ProtoOptions", "Query", "QueryList", "RecordedCall", "RequestOptions", "Responder", "RouteBuilder", "Row", "RowsOptions", "ScenarioContext", "ScenarioOptions", "ServerSentEvent", "SlicetestOptions", "Stub", "StubResponse", "SubmitOptions", "TableChanges", "TokenOptions", "Trace", "UploadedFile", "WebhookOptions", "WebhookProvider", "Where"] },
  "slicetest/vitest": { source: "src/vitest.ts", values: ["YAML_SCENARIOS", "loadConfigFile", "slicetest", "slicetestPlugin"], types: ["SlicetestOptions"] },
  "slicetest/yaml": { source: "src/yaml.ts", values: ["YamlScenarioError", "conditionSkips", "lookup", "parseScenarioFile", "scenarioTitle"], types: ["ChangeSpec", "ChangesStep", "ChaosStep", "CheckpointStep", "Conditions", "DbStep", "EnvCondition", "FilePart", "GrpcStep", "InsertStep", "LogStep", "MailStep", "MakeStep", "OrderStep", "ReceivedStep", "RequestStep", "SetStep", "SnapshotStep", "SqlStep", "Step", "StubStep", "SubmitStep", "UseStep", "YamlFile", "YamlScenario"] },
};

/** The names an entry point re-exports, split into values and types. `export *` would hide names, so it is refused. */
function exportedNames(source: string) {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  if (/\bexport\s*\*/.test(code)) throw new Error("an entry point must list its exports by name, not `export *`");
  const values: string[] = [];
  const types: string[] = [];
  for (const [, whole, list] of code.matchAll(/\bexport\s+(type\s+)?\{([^}]*)\}/g)) {
    for (const item of list!.split(",")) {
      const part = item.trim();
      if (!part) continue;
      const inline = /^type\s+/.test(part);
      const name = part.replace(/^type\s+/, "").split(/\s+as\s+/).pop()!.trim();
      (whole || inline ? types : values).push(name);
    }
  }
  return { values: values.sort(), types: types.sort() };
}

describe.each(Object.entries(PUBLIC_API))("%s", (entry, expected) => {
  test("exports exactly the documented names", async () => {
    const found = exportedNames(await readFile(path.join(repoRoot, expected.source), "utf8"));
    expect({ values: found.values, types: found.types }).toEqual({ values: [...expected.values].sort(), types: [...expected.types].sort() });
  });

  test("what is listed as a value exists at runtime, and nothing else does", async () => {
    const loaded = (await import(path.join(repoRoot, expected.source))) as Record<string, unknown>;
    expect(Object.keys(loaded).sort(), entry).toEqual([...expected.values].sort());
  });
});
