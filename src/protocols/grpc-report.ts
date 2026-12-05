/** The gRPC lines of the run's coverage and usage reports. */
import { type ProtoSchema } from "./grpc.js";

/**
 * Which of the app's gRPC methods the scenarios called, and with which statuses (`hits` holds `method STATUS`).
 * A method counts as covered when any scenario called it.
 */
export function formatGrpcCoverage(schema: ProtoSchema, hits: Set<string>) {
  const methods = [...schema.methods.keys()];
  const seen = new Map(methods.map((m) => [m, [...hits].filter((h) => h.startsWith(`${m} `)).map((h) => h.slice(m.length + 1)).sort()]));
  const covered = methods.filter((m) => seen.get(m)!.length > 0).length;
  const percent = methods.length ? Math.round((covered / methods.length) * 100) : 100;
  const width = Math.max(0, ...methods.map((m) => m.length));
  const lines = methods.map((m) => `  ${m.padEnd(width)}  ${seen.get(m)!.length ? `✓ ${seen.get(m)!.join(", ")}` : "✗"}`);
  const markdown = [
    `### slicetest: gRPC coverage ${percent}%`,
    "",
    `${covered} of ${methods.length} methods in \`${schema.label}\` were called by a scenario.`,
    "",
    "| Method | Statuses |",
    "|---|---|",
    ...methods.map((m) => `| \`${m}\` | ${seen.get(m)!.length ? `✅ ${seen.get(m)!.join(", ")}` : "❌"} |`),
    "",
  ].join("\n");
  return { covered, total: methods.length, percent, markdown, text: `slicetest: gRPC coverage (${schema.label}): ${covered}/${methods.length} methods (${percent}%)\n${lines.join("\n")}` };
}

/** The methods of a gRPC stub's service the app called, deprecated ones marked. */
export function formatGrpcUsage(name: string, schema: ProtoSchema, used: Set<string>) {
  const all = [...schema.methods.values()];
  const methods = all.filter((m) => used.has(m.key));
  const deprecated = methods.filter((m) => m.deprecated);
  const width = Math.max(0, ...methods.map((m) => m.key.length));
  const text = [
    `slicetest: the app used ${methods.length} of ${all.length} methods of ${name} (${schema.label})${deprecated.length ? `, ${deprecated.length} deprecated` : ""}`,
    ...methods.map((m) => `  ${m.deprecated ? `${m.key.padEnd(width)}  ⚠ deprecated` : m.key}`),
  ].join("\n");
  const markdown = [
    `### slicetest: ${name} API usage`,
    "",
    `The app called ${methods.length} of ${all.length} methods in \`${schema.label}\`${deprecated.length ? `, **${deprecated.length} deprecated**` : ""}.`,
    "",
    ...methods.map((m) => `- \`${m.key}\`${m.deprecated ? " ⚠️ deprecated" : ""}`),
    "",
  ].join("\n");
  return { text, markdown, deprecated: deprecated.map((m) => m.key) };
}
