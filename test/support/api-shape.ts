import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * The public declarations of a package entry point, read from the `.d.ts` files `tsc` emits: every exported name
 * with its full declaration, then the declarations those refer to (the shape of `SlicetestOptions` is as public
 * as its name). TypeScript 7 has no JavaScript compiler API, so this reads the emitted text: `tsc` writes one
 * top-level statement per column-0 line, which is all it relies on.
 */

interface Decl {
  file: string;
  name: string;
  text: string;
}
interface Binding {
  file: string;
  name: string;
}
interface Module {
  file: string;
  declared: Map<string, Decl[]>;
  /** Names this file imports, by local name. */
  imports: Map<string, Binding>;
  /** Names this file re-exports from elsewhere, by exported name. */
  reexports: Map<string, Binding>;
  /** `export * from`. */
  stars: string[];
  /** `export { a, b }` of local names. */
  locals: Map<string, string>;
}

/** Comments out, string literals kept (a glob such as `"**\/*.yaml"` holds `/*`). */
export function stripComments(source: string): string {
  let out = "";
  for (let i = 0; i < source.length; ) {
    const c = source[i]!;
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < source.length && source[j] !== c) j += source[j] === "\\" ? 2 : 1;
      out += source.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? source.length : end + 2;
    } else if (c === "/" && source[i + 1] === "/") {
      const end = source.indexOf("\n", i);
      i = end < 0 ? source.length : end;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Statements start on a column-0 line; indented lines and a closing `}` continue the previous one. */
export function topLevelStatements(source: string): string[] {
  const statements: string[] = [];
  for (const line of stripComments(source).split(/\r?\n/)) {
    if (line.trim() === "") continue;
    if (statements.length > 0 && /^[\s}]/.test(line)) statements[statements.length - 1] += `\n${line.trimEnd()}`;
    else statements.push(line.trimEnd());
  }
  return statements;
}

const DECLARATION = /^(?:export\s+)?(?:declare\s+)?(?:default\s+)?(?:abstract\s+)?(?:interface|type|class|enum|const\s+enum|const|let|var|function\*?|namespace|module)\s+([A-Za-z_$][\w$]*)/;

/** `{ a, b as c, type D }` into [exported name, original name] pairs. */
function names(list: string): [string, string][] {
  return list
    .split(",")
    .map((s) => s.trim().replace(/^type\s+/, ""))
    .filter(Boolean)
    .map((s) => {
      const [orig, as] = s.split(/\s+as\s+/);
      return [as ?? orig!, orig!];
    });
}

/** `./x.js` from `dir/file.d.ts` is `dir/x.d.ts`; anything not relative is a package, which isn't ours to pin. */
function resolve(from: string, spec: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  return path.posix.normalize(path.posix.join(path.posix.dirname(from), spec)).replace(/\.js$/, "") + ".d.ts";
}

export class Declarations {
  #modules = new Map<string, Module>();
  constructor(private readonly root: string) {}

  module(file: string): Module | undefined {
    const known = this.#modules.get(file);
    if (known) return known;
    let source: string;
    try {
      source = readFileSync(path.join(this.root, file), "utf8");
    } catch {
      return undefined;
    }
    const m: Module = { file, declared: new Map(), imports: new Map(), reexports: new Map(), stars: [], locals: new Map() };
    this.#modules.set(file, m);
    for (const statement of topLevelStatements(source)) {
      const flat = statement.replace(/\s+/g, " ");
      let match: RegExpMatchArray | null;
      if ((match = flat.match(/^import (?:type )?(?:(\w+)\s*,?\s*)?(?:\{(.*)\}|\* as (\w+))? ?from "([^"]+)";?$/))) {
        const target = resolve(file, match[4]!);
        if (!target) continue;
        if (match[1]) m.imports.set(match[1], { file: target, name: "default" });
        if (match[2]) for (const [local, orig] of names(match[2])) m.imports.set(local, { file: target, name: orig });
      } else if ((match = flat.match(/^export (?:type )?\* from "([^"]+)";?$/))) {
        const target = resolve(file, match[1]!);
        if (target) m.stars.push(target);
      } else if ((match = flat.match(/^export (?:type )?\{(.*)\} from "([^"]+)";?$/))) {
        const target = resolve(file, match[2]!);
        if (target) for (const [exported, orig] of names(match[1]!)) m.reexports.set(exported, { file: target, name: orig });
      } else if ((match = flat.match(/^export (?:type )?\{(.*)\};?$/))) {
        for (const [exported, orig] of names(match[1]!)) m.locals.set(exported, orig);
      } else if ((match = statement.match(DECLARATION))) {
        const list = m.declared.get(match[1]!) ?? [];
        list.push({ file, name: match[1]!, text: statement });
        m.declared.set(match[1]!, list);
      }
    }
    return m;
  }

  /** What `name` in `file` is: its declarations, followed through imports and re-exports. */
  lookup(file: string, name: string, seen = new Set<string>()): Decl[] | undefined {
    const key = `${file}\0${name}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
    const m = this.module(file);
    if (!m) return undefined;
    const local = m.declared.get(name);
    if (local) return local;
    const alias = m.locals.get(name);
    if (alias && alias !== name) return this.lookup(file, alias, seen);
    const imported = m.imports.get(name) ?? m.reexports.get(name);
    if (imported) return this.lookup(imported.file, imported.name, seen);
    for (const star of m.stars) {
      const found = this.lookup(star, name, seen);
      if (found) return found;
    }
    return undefined;
  }

  /** The names an entry point exports, each with the declarations behind it. */
  exports(entry: string): Map<string, Decl[]> {
    const out = new Map<string, Decl[]>();
    const m = this.module(entry);
    if (!m) throw new Error(`api-shape: ${entry} was not emitted`);
    const add = (exported: string, decls: Decl[] | undefined) => {
      if (!decls) throw new Error(`api-shape: ${entry} exports ${exported}, which was not found in the emitted declarations`);
      out.set(exported, decls);
    };
    for (const [exported, b] of m.reexports) add(exported, this.lookup(b.file, b.name));
    for (const [exported, orig] of m.locals) add(exported, this.lookup(entry, orig));
    for (const [name, decls] of m.declared) if (/^export\s/.test(decls[0]!.text)) add(name, decls);
    return out;
  }

  /** What a declaration's text refers to, each name with all its declarations (overloads). */
  references(decl: Decl): Decl[][] {
    const m = this.module(decl.file)!;
    const found: Decl[][] = [];
    // A string literal type names no type.
    const text = decl.text.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '""');
    for (const match of text.matchAll(/import\("([^"]+)"\)\.([A-Za-z_$][\w$]*)/g)) {
      const target = resolve(decl.file, match[1]!);
      const decls = target && this.lookup(target, match[2]!);
      if (decls) found.push(decls);
    }
    for (const match of text.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)(?![\w$])(?!\??:|\()/g)) {
      const name = match[1]!;
      const decls = this.lookup(decl.file, name);
      // The declaration's own name is not a reference to it.
      if (decls && (m.declared.has(name) || m.imports.has(name))) found.push(decls);
    }
    return found;
  }
}

/** The text pinned for one entry point. */
export function describeEntry(root: string, entry: string): string {
  const decls = new Declarations(root);
  const exported = decls.exports(entry);
  const printed = new Set<Decl>();
  const lines: string[] = [];
  const key = (d: Decl) => `${d.file}\0${d.name}`;
  const exportedKeys = new Set([...exported.values()].flat().map(key));

  lines.push("// Exports", "");
  for (const [name, list] of [...exported].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`// ${name}`);
    for (const d of list) {
      printed.add(d);
      lines.push(d.text.replace(/^export\s+/, "").replace(/^declare\s+/, ""));
    }
    lines.push("");
  }

  const referenced = new Map<string, Decl[]>();
  const queue = [...printed];
  while (queue.length > 0) {
    for (const group of decls.references(queue.pop()!)) {
      if (exportedKeys.has(key(group[0]!)) || referenced.has(key(group[0]!))) continue;
      referenced.set(key(group[0]!), group);
      queue.push(...group);
    }
  }
  // The file is part of the heading, so two types of one name stay apart and the order is stable.
  lines.push("// Declarations the exports refer to", "");
  for (const [, group] of [...referenced].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`// ${group[0]!.file.replace(/\.d\.ts$/, "")}: ${group[0]!.name}`);
    for (const d of group) lines.push(d.text.replace(/^export\s+/, "").replace(/^declare\s+/, ""));
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

interface SchemaNode {
  $ref?: string;
  properties?: Record<string, SchemaNode>;
  required?: string[];
  items?: SchemaNode;
  additionalProperties?: SchemaNode | boolean;
  oneOf?: SchemaNode[];
  anyOf?: SchemaNode[];
  allOf?: SchemaNode[];
  if?: SchemaNode;
  then?: SchemaNode;
  else?: SchemaNode;
  enum?: unknown[];
  $defs?: Record<string, SchemaNode>;
}

/**
 * Every key path a JSON Schema accepts, one per line: `db.migrate.atlas.dir`, `stubs[].name`, `app.ready (required)`.
 * Keys that must be present and the values an `enum` allows are part of the line, because a newly required key or
 * a dropped value fails a file that passed before. A `$ref` back into itself is written as `-> #/$defs/step`.
 */
export function schemaKeyPaths(schema: SchemaNode): string[] {
  const lines = new Set<string>();
  const follow = (ref: string): SchemaNode | undefined => ref.replace(/^#\//, "").split("/").reduce<unknown>((n, k) => (n as Record<string, unknown> | undefined)?.[k], schema) as SchemaNode | undefined;
  const walk = (node: SchemaNode | undefined, prefix: string, via: string[]) => {
    if (!node || typeof node !== "object") return;
    if (node.$ref) {
      if (via.includes(node.$ref)) lines.add(`${prefix || "."} -> ${node.$ref}`);
      else walk(follow(node.$ref), prefix, [...via, node.$ref]);
      return;
    }
    for (const list of [node.oneOf, node.anyOf, node.allOf]) for (const n of list ?? []) walk(n, prefix, via);
    for (const n of [node.if, node.then, node.else]) walk(n, prefix, via);
    for (const [key, child] of Object.entries(node.properties ?? {})) {
      const here = prefix ? `${prefix}.${key}` : key;
      const values = child.enum ? ` enum: ${child.enum.map(String).join("|")}` : "";
      lines.add(`${here}${node.required?.includes(key) ? " (required)" : ""}${values}`);
      walk(child, here, via);
    }
    if (node.items) walk(node.items, `${prefix}[]`, via);
    if (node.additionalProperties && typeof node.additionalProperties === "object") walk(node.additionalProperties, `${prefix}.*`, via);
  };
  walk(schema, "", []);
  return [...lines].sort();
}
