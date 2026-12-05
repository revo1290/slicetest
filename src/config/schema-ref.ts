import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export type SchemaKind = "scenario" | "config";

/**
 * Where the editor finds slicetest's JSON Schema for a YAML file written at `file`: the installed
 * package, as a path relative to the file (yaml-language-server resolves it from the file's folder),
 * so it works offline and matches the installed version. Without one, the URL of this version.
 */
export function schemaRef(kind: SchemaKind, file: string) {
  const name = `${kind}.schema.json`;
  const from = path.dirname(path.resolve(file));
  const relative = (target: string) => {
    const rel = path.relative(from, target);
    // Another drive on Windows: no relative path leads there.
    if (path.isAbsolute(rel)) return undefined;
    const posix = rel.split(path.sep).join("/");
    return posix.startsWith("../") ? posix : `./${posix}`;
  };
  for (let dir = from; ; dir = path.dirname(dir)) {
    // Not the resolved (real) path: with pnpm that is a versioned store folder that an upgrade removes.
    const installed = path.join(dir, "node_modules", "slicetest", "schema", name);
    if (existsSync(installed)) return relative(installed) ?? schemaUrl(name);
    const pkg = readPackage(path.join(dir, "package.json"));
    if (pkg?.name === "slicetest" && existsSync(path.join(dir, "schema", name))) return relative(path.join(dir, "schema", name)) ?? schemaUrl(name);
    // Declared but not installed yet (`init` before `npm install`): where it will be.
    if (pkg && (pkg.dependencies?.slicetest || pkg.devDependencies?.slicetest)) return relative(installed) ?? schemaUrl(name);
    if (path.dirname(dir) === dir) return schemaUrl(name);
  }
}

/** The modeline yaml-language-server (VS Code's YAML extension, and others) reads. */
export const schemaLine = (kind: SchemaKind, file: string) => `# yaml-language-server: $schema=${schemaRef(kind, file)}`;

function readPackage(file: string): { name?: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function schemaUrl(name: string) {
  const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
  return `https://unpkg.com/slicetest@${version}/schema/${name}`;
}
