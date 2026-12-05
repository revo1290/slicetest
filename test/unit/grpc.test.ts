import path from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import { ProtoSchema, statusCode, statusName } from "../../src/protocols/grpc.js";
import { decodeMessage } from "../../src/protocols/grpc-decode.js";
import { encodeJson, fromJson } from "../../src/protocols/grpc-encode.js";
import { frame, unframe } from "../../src/protocols/grpc-framing.js";
import { gzipSync } from "node:zlib";
import { fixtures } from "../support/paths.js";

const root = path.join(fixtures, "grpc");
let schema: ProtoSchema;
beforeAll(async () => {
  schema = await ProtoSchema.load(["protos/billing/v1/billing.proto"], ["protos"], root, "stubs.billing.grpc.proto");
});

describe("loading", () => {
  test("lists the methods of the services, imports found through include", () => {
    expect([...schema.methods.keys()]).toEqual(["billing.v1.Billing/Charge", "billing.v1.Billing/Refund", "billing.v1.Billing/WatchCharge", "billing.v1.Billing/LegacyCharge"]);
    const watch = schema.method("billing.v1.Billing/WatchCharge")!;
    expect([watch.serverStreaming, watch.clientStreaming]).toEqual([true, false]);
    expect(schema.method("/billing.v1.Billing/LegacyCharge")!.deprecated).toBe(true);
  });

  test("a missing import names the file and the include setting", async () => {
    await expect(ProtoSchema.load(["protos/billing/v1/billing.proto"], [], root, "stubs.billing.grpc.proto")).rejects.toThrow(
      /common\/v1\/money\.proto \(imported by protos[\\/]billing[\\/]v1[\\/]billing\.proto\).*stubs\.billing\.grpc\.include/s,
    );
  });

  test("a missing file is named", async () => {
    await expect(ProtoSchema.load(["protos/nope.proto"], [], root, "grpc.proto")).rejects.toThrow(/grpc\.proto: can't read .*nope\.proto/);
  });

  test("an unknown method names the closest one", () => {
    expect(() => schema.require("billing.v1.Billing/Chrage", "stub billing")).toThrow("stub billing: billing.v1.Billing/Chrage is not a method in protos/billing/v1/billing.proto (closest: billing.v1.Billing/Charge)");
    expect(() => schema.require("Charge", "stub billing")).toThrow(/written package\.Service\/Method/);
  });
});

describe("JSON to protobuf", () => {
  const type = () => schema.method("billing.v1.Billing/Charge")!.input;

  test("accepts proto and camelCase names, 64-bit integers as numbers or strings", () => {
    const a = fromJson(type(), { customer_id: "c1", total: { currency: "JPY", amount: 1200 } });
    const b = fromJson(type(), { customerId: "c1", total: { currency: "JPY", amount: "1200" } });
    expect(a.problems).toEqual([]);
    expect(b.problems).toEqual([]);
    expect(Buffer.from(encodeJson(type(), { customerId: "c1", total: { amount: "1200", currency: "JPY" } }, "x"))).toEqual(Buffer.from(encodeJson(type(), { customer_id: "c1", total: { currency: "JPY", amount: 1200 } }, "x")));
  });

  test("lists unknown fields, wrong types, enum values and oneof conflicts with their paths", () => {
    const { problems } = fromJson(type(), { customer: "c1", total: { amount: "lots", currency: 3 }, tags: "a", metadata: { k: 1 }, card_token: "t", bank_account: "b" });
    expect(problems).toEqual([
      "customer: billing.v1.ChargeRequest has no field customer (fields: customer_id, total, metadata, tags, card_token, bank_account)",
      'total.amount: expected an integer (int64), got "lots"',
      "total.currency: expected a string, got 3",
      'tags: expected a list (repeated string), got "a"',
      "metadata.k: expected a string, got 1",
      "only one of card_token, bank_account can be set (oneof source)",
    ]);
    const charge = schema.method("billing.v1.Billing/Charge")!.output;
    expect(fromJson(charge, { status: "DONE", created_at: "yesterday" }).problems).toEqual([
      'status: "DONE" isn\'t a value of billing.v1.ChargeStatus (CHARGE_STATUS_UNSPECIFIED, PENDING, SUCCEEDED, FAILED)',
      'created_at: expected an RFC 3339 time such as "2026-01-02T03:04:05Z" (google.protobuf.Timestamp), got "yesterday"',
    ]);
    expect(fromJson(charge, { total: { amount: 2 ** 64 } }).problems).toEqual(["total.amount: 18446744073709552000 is out of range for int64 (-9223372036854775808 to 9223372036854775807)"]);
  });

  test("encodeJson throws with every problem", () => {
    expect(() => encodeJson(type(), { nope: 1 }, "stub billing reply")).toThrow("slicetest: stub billing reply doesn't match billing.v1.ChargeRequest:\n  nope: billing.v1.ChargeRequest has no field nope");
  });
});

describe("protobuf to JSON", () => {
  test("round-trips with defaults filled in and well-known types in their JSON form", () => {
    const charge = schema.method("billing.v1.Billing/Charge")!.output;
    const bytes = encodeJson(charge, { id: "ch_1", status: "SUCCEEDED", created_at: "2026-01-02T03:04:05.5Z" }, "x");
    expect(decodeMessage(charge, bytes)).toEqual({ json: { id: "ch_1", status: "SUCCEEDED", createdAt: "2026-01-02T03:04:05.5Z" }, problems: [] });
    expect(decodeMessage(charge, new Uint8Array())).toEqual({ json: { id: "", status: "CHARGE_STATUS_UNSPECIFIED" }, problems: [] });
  });

  test("64-bit integers stay numbers while exact, strings past that", () => {
    const req = schema.method("billing.v1.Billing/Charge")!.input;
    expect(decodeMessage(req, encodeJson(req, { total: { amount: "9007199254740993" } }, "x")).json!.total).toEqual({ currency: "", amount: "9007199254740993" });
    expect(decodeMessage(req, encodeJson(req, { total: { amount: 5 } }, "x")).json!.total).toEqual({ currency: "", amount: 5 });
  });

  test("reports field numbers the type doesn't have, wrong wire types, unknown enum numbers and bad UTF-8", () => {
    const charge = schema.method("billing.v1.Billing/Charge")!.output;
    // field 9 (varint 1), status (field 2) = 7, id (field 1) as a varint, then id with invalid UTF-8.
    const bytes = Uint8Array.from([0x48, 0x01, 0x10, 0x07, 0x08, 0x01, 0x0a, 0x01, 0xff]);
    expect(decodeMessage(charge, bytes).problems).toEqual([
      "field number 9 (varint) isn't in billing.v1.Payment",
      "status: 7 isn't a value of billing.v1.ChargeStatus (CHARGE_STATUS_UNSPECIFIED = 0, PENDING = 1, SUCCEEDED = 2, FAILED = 3)",
      "id: sent as varint, but string is length-delimited",
      "id: a string field holds bytes that aren't UTF-8",
    ]);
    expect(decodeMessage(charge, Uint8Array.from([0x0a, 0x05, 0x01])).problems).toEqual(["not a valid protobuf message: a field claims 5 bytes, 1 are left"]);
  });
});

test("frames, compressed frames and status names", () => {
  const a = Buffer.from("hello");
  const gz = gzipSync(Buffer.from("zipped"));
  const head = Buffer.alloc(5);
  head[0] = 1;
  head.writeUInt32BE(gz.length, 1);
  expect(unframe(Buffer.concat([frame(a), head, gz]), "gzip").map((m) => Buffer.from(m).toString())).toEqual(["hello", "zipped"]);
  expect(() => unframe(Buffer.concat([head, gz]), "snappy")).toThrow(/compressed with snappy/);
  expect(() => unframe(frame(a).subarray(0, 7))).toThrow(/claims 5 bytes, 2 arrived/);
  expect([statusCode("unavailable"), statusCode(5), statusCode("14"), statusName(14), statusName(99)]).toEqual([14, 5, 14, "UNAVAILABLE", "99"]);
  expect(() => statusCode("DOWN")).toThrow(/must be a gRPC status such as UNAVAILABLE/);
});
