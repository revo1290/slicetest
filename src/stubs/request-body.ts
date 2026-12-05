export function isForm(contentType: string | undefined) {
  return !!contentType && contentType.split(";")[0]!.trim().toLowerCase() === "application/x-www-form-urlencoded";
}

/** A file in a multipart body, as `call.form` shows it. `text` only for text, JSON, XML and CSV files. */
export interface UploadedFile {
  filename: string;
  type: string;
  size: number;
  text?: string;
}

const TEXTUAL = /^(text\/|application\/(json|xml|csv|x-ndjson|yaml|javascript)|[^;]*\+(json|xml))/i;

/** Fields of a `multipart/form-data` body, files as `{ filename, type, size, text }`. Undefined if it can't be parsed. */
export async function parseMultipart(raw: Buffer, contentType: string): Promise<Record<string, unknown> | undefined> {
  let data: FormData;
  try {
    data = await new Response(new Uint8Array(raw), { headers: { "content-type": contentType } }).formData();
  } catch {
    return undefined;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of data) {
    const v: unknown =
      typeof value === "string"
        ? value
        : ({
            filename: value.name,
            type: value.type,
            size: value.size,
            ...(TEXTUAL.test(value.type) ? { text: await value.text() } : {}),
          } satisfies UploadedFile);
    // `out[key]` would read Object's `constructor` and set the prototype for `__proto__`.
    const prev = Object.hasOwn(out, key) ? out[key] : undefined;
    Object.defineProperty(out, key, { value: prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v], enumerable: true, writable: true, configurable: true });
  }
  return out;
}

export function parseJson(body: string) {
  if (!body) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}
