/** gRPC's length-prefixed messages, `grpc-message` encoding and metadata. */
import { gunzipSync, inflateSync } from "node:zlib";

/** One length-prefixed message, uncompressed. */
export function frame(message: Uint8Array): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt32BE(message.length, 1);
  return Buffer.concat([head, message]);
}

/** The messages in a request or response body; compressed ones are inflated with `encoding` (gzip, deflate). */
export function unframe(body: Buffer, encoding?: string): Uint8Array[] {
  const out: Uint8Array[] = [];
  let pos = 0;
  while (pos < body.length) {
    if (pos + 5 > body.length) throw new Error(`a message frame is cut short (${body.length - pos} of 5 header bytes)`);
    const compressed = body[pos]!;
    const len = body.readUInt32BE(pos + 1);
    if (pos + 5 + len > body.length) throw new Error(`a message frame claims ${len} bytes, ${body.length - pos - 5} arrived`);
    let msg: Uint8Array = body.subarray(pos + 5, pos + 5 + len);
    if (compressed) {
      const enc = (encoding ?? "identity").toLowerCase();
      if (enc === "gzip") msg = gunzipSync(msg);
      else if (enc === "deflate") msg = inflateSync(msg);
      else throw new Error(`a message is compressed with ${enc}, which slicetest can't read (it reads gzip and deflate)`);
    }
    out.push(msg);
    pos += 5 + len;
  }
  return out;
}

/** gRPC percent-encodes `grpc-message`. */
export function encodeStatusMessage(s: string) {
  return s.replace(/[^\x20-\x24\x26-\x7e]/gu, (c) => [...Buffer.from(c, "utf8")].map((b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join(""));
}

export function decodeStatusMessage(s: string | undefined) {
  if (!s) return "";
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** HTTP/2 headers as metadata: pseudo-headers and transport headers left out, `-bin` values kept as sent (base64). */
export function metadataOf(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const skip = new Set(["content-type", "te", "grpc-encoding", "grpc-accept-encoding", "grpc-timeout", "user-agent", "grpc-status", "grpc-message", "grpc-status-details-bin", "content-length", "accept-encoding"]);
  return Object.fromEntries(
    Object.entries(headers).flatMap(([k, v]) => (k.startsWith(":") || skip.has(k) || v === undefined ? [] : [[k, Array.isArray(v) ? v.join(", ") : String(v)]])),
  );
}
