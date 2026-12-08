/**
 * The version of the JSON that `session --format json`, the MCP tools' `format: "json"` and
 * `list --json` print (schema/session-output.schema.json, schema/list-output.schema.json).
 * Raised when a key is removed, renamed or changes type; an added key keeps it.
 */
export const OUTPUT_SCHEMA_VERSION = 1;

/** `value` as the JSON a tool reads, with `schemaVersion` first. */
export function machineJson(value: object): string {
  return JSON.stringify({ schemaVersion: OUTPUT_SCHEMA_VERSION, ...value }, null, 2);
}
