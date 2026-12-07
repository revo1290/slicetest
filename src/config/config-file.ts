import { parse } from "yaml";

/** The options a config file holds. Its keys are checked later, where they are used. */
export function parseConfigText<T extends object = Record<string, unknown>>(text: string, file: string): T {
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (e) {
    throw new Error(`slicetest: ${file} is not valid YAML: ${e instanceof Error ? e.message : e}`);
  }
  if (doc === null || doc === undefined) return {} as T;
  if (typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error(`slicetest: ${file} must be a mapping of options (app, db, stubs, …), not ${Array.isArray(doc) ? "a list" : `a ${typeof doc}`}`);
  }
  return doc as T;
}
