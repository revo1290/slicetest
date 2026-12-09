/**
 * When requests to the app and calls to stubs started and ended (`performance.now()`),
 * kept beside the objects rather than on them, so that the public shapes (and snapshots
 * of them) don't change. Used to put a scenario's events in order for `diagram()`.
 */
export const timeline = new WeakMap<object, { start: number; end?: number }>();

/** What a request carried, for the HTML report: also kept beside the response, so `HttpResponse` stays as it is. */
export const sent = new WeakMap<object, { headers: Record<string, string>; body?: string }>();

/** A request body as the report shows it: text as sent, anything binary as its size. */
export function describePayload(payload: unknown): string | undefined {
  if (payload === undefined) return undefined;
  if (typeof payload === "string") return payload;
  if (payload instanceof URLSearchParams) return payload.toString();
  if (payload instanceof FormData) return `[multipart form, ${[...payload.keys()].length} fields]`;
  if (payload instanceof Blob) return `[${payload.type || "binary"}, ${payload.size} bytes]`;
  if (payload instanceof ArrayBuffer) return `[binary, ${payload.byteLength} bytes]`;
  if (ArrayBuffer.isView(payload)) return `[binary, ${payload.byteLength} bytes]`;
  return String(payload);
}

export type LogLine = { at: number; text: string };
export const processLogs = new WeakMap<object, readonly LogLine[]>();
