import type http from "node:http";
import { expect, test } from "vitest";
import { sendHttp } from "../../src/stubs/http-wire.js";
import type { RecordedCall, StubResponse } from "../../src/stubs/stub.js";

function send(out: StubResponse) {
  const sent: { status?: number; headers?: http.OutgoingHttpHeaders; payload?: unknown } = {};
  const res = {
    writeHead: (status: number, headers: http.OutgoingHttpHeaders) => ((sent.status = status), (sent.headers = headers), res),
    end: (payload: unknown) => (sent.payload = payload),
  } as unknown as http.ServerResponse;
  const call = { method: "GET", path: "/", query: new URLSearchParams(), headers: {}, body: "", json: undefined, params: {}, matched: false } as RecordedCall;
  sendHttp(call, res, out);
  return { sent, call };
}

test("an object body is sent as JSON, with a content type unless the stub gave one in any letter case", () => {
  const plain = send({ status: 201, body: { ok: true } });
  expect(plain.sent).toMatchObject({ status: 201, headers: { "content-type": "application/json" }, payload: '{"ok":true}' });
  expect(plain.call.response).toEqual({ status: 201, headers: { "content-type": "application/json" }, body: '{"ok":true}' });
  const own = send({ body: { ok: true }, headers: { "Content-Type": "application/vnd.api+json" } });
  expect(own.sent.headers).toEqual({ "Content-Type": "application/vnd.api+json" });
  expect(own.call.response!.headers).toEqual({ "content-type": "application/vnd.api+json" });
});

test("a string or bytes body is sent as it is, and the status defaults to 200", () => {
  expect(send({ body: "plain text" })).toMatchObject({ sent: { status: 200, payload: "plain text" }, call: { response: { status: 200, body: "plain text" } } });
  const bytes = send({ body: new TextEncoder().encode("é").buffer });
  expect(bytes.sent.payload).toBeInstanceOf(Uint8Array);
  expect(bytes.call.response!.body).toBe("é");
  expect(send({}).call.response).toEqual({ status: 200, headers: {}, body: "" });
});

test("a typed-array view is sent as the bytes it covers, not its whole buffer", () => {
  const view = new Uint16Array(new TextEncoder().encode("abcd").buffer, 2, 1);
  expect(Buffer.from(send({ body: view }).sent.payload as Uint8Array).toString()).toBe("cd");
});
