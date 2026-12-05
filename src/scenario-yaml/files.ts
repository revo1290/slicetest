import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { SubmitOptions } from "../protocols/form.js";
import { interpolate, type Vars } from "./interpolate.js";
import type { FilePart } from "./step.js";

export interface PreparedReply {
  /** Interpolated per call. */
  template: unknown;
  /** A binary file's content, sent as it is. */
  bytes?: Uint8Array;
}

const TEXT_FILE = /^(text\/|application\/(xml|javascript)|image\/svg)/;

/** A reply with `file:` read once: JSON and YAML become the body (still templated), other text as a string, the rest as bytes. */
export async function prepareReply(reply: Record<string, unknown>, vars: Vars, base = process.cwd()): Promise<PreparedReply> {
  if (typeof reply.file !== "string") return { template: reply };
  const { file: name, ...rest } = reply;
  const file = path.resolve(base, interpolate(name, vars) as string);
  const bytes = await readFile(file).catch(() => {
    throw new Error(`reply file: can't read ${file}`);
  });
  const ext = path.extname(file).toLowerCase();
  const headers = { ...(rest.headers as Record<string, string> | undefined) };
  const hasType = Object.keys(headers).some((h) => h.toLowerCase() === "content-type");
  if (ext === ".json" || ext === ".yaml" || ext === ".yml") {
    let body: unknown;
    try {
      body = ext === ".json" ? JSON.parse(bytes.toString("utf8")) : parseYaml(bytes.toString("utf8"));
    } catch (e) {
      throw new Error(`reply file ${file}: ${(e as Error).message}`);
    }
    return { template: { ...rest, headers, body } };
  }
  const type = MIME[ext] ?? "application/octet-stream";
  if (!hasType) headers["content-type"] = type;
  if (TEXT_FILE.test(type)) return { template: { ...rest, headers, body: bytes.toString("utf8") } };
  return { template: { ...rest, headers }, bytes: new Uint8Array(bytes) };
}

const MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
  ".pdf": "application/pdf", ".json": "application/json", ".csv": "text/csv", ".txt": "text/plain", ".xml": "application/xml",
  ".zip": "application/zip", ".html": "text/html", ".md": "text/markdown", ".yaml": "text/yaml", ".yml": "text/yaml",
};

/** A `{ file }` / `{ content }` part as a File: files are read relative to the scenario file. */
async function toFile(name: string, p: FilePart, base = process.cwd()): Promise<File> {
  if (p.file !== undefined) {
    const file = path.resolve(base, p.file);
    const bytes = await readFile(file).catch(() => {
      throw new Error(`field "${name}": can't read ${file}`);
    });
    const type = p.type ?? MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream";
    return new File([new Uint8Array(bytes)], p.filename ?? path.basename(file), { type });
  }
  const content = typeof p.content === "string" ? p.content : JSON.stringify(p.content);
  return new File([content], p.filename ?? name, { type: p.type ?? (typeof p.content === "string" ? "text/plain" : "application/json") });
}

/** A YAML `multipart:` mapping as FormData. */
export async function multipart(fields: Record<string, unknown>, base?: string) {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    for (const part of Array.isArray(value) ? value : [value]) {
      if (part && typeof part === "object") data.append(name, await toFile(name, part as FilePart, base));
      else data.append(name, String(part));
    }
  }
  return data;
}

/** Submit fields with `{ file }` / `{ content }` values turned into Files. */
export async function withFiles(fields: Record<string, unknown> | undefined, base?: string) {
  if (!fields) return undefined;
  const out: NonNullable<SubmitOptions["fields"]> = {};
  for (const [name, v] of Object.entries(fields)) {
    out[name] = v && typeof v === "object" && !Array.isArray(v) ? await toFile(name, v as FilePart, base) : (v as string);
  }
  return out;
}
