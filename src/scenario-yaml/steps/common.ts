import type { StepKind } from "../step.js";
import { GRPC_CONDITION_KEYS, GRPC_METHOD, HTTP_CONDITION_KEYS, isMapping, type StepCheck } from "./check.js";

const EXPECT_KEYS: Partial<Record<StepKind, string[]>> = {
  grpc: ["status", "statusMessage", "message", "messages", "metadata", "trailers", "duration"],
  request: ["status", "statuses", "headers", "json", "text", "html", "queries", "schema", "duration", "cookies", "events"],
  submit: ["status", "headers", "json", "text", "html", "schema", "duration", "cookies", "events"],
  sql: ["rows", "count"],
  db: ["rows", "count"],
};

export function checkShared(c: StepCheck) {
  const { raw, kind, at, fail, keysOf } = c;
  const expect = raw.expect as Record<string, unknown> | undefined;

  if (raw.within !== undefined && (typeof raw.within !== "number" || raw.within <= 0)) fail(at("within"), "`within` must be a positive number of milliseconds");
  const events = expect?.events;
  if (events !== undefined && !(Array.isArray(events) && events.every(isMapping))) {
    fail(at("expect"), "`expect.events` is a list of events, each a subset of { event, data, id }: [{ event: message_stop }]");
  }
  const cookies = expect?.cookies;
  if (cookies !== undefined && (!isMapping(cookies) || Object.values(cookies).some((v) => v !== null && !isMapping(v)))) {
    fail(at("expect"), "`expect.cookies` maps cookie names to attributes ({ sid: { httpOnly: true } }), {} for any value, or null for a cookie that must not be set");
  }
  const duration = expect?.duration;
  if (duration !== undefined && !((typeof duration === "number" && duration > 0) || isMapping(duration))) {
    fail(at("expect"), "`expect.duration` is a number of milliseconds (at most), or a matcher such as { $lt: 200 }");
  }
  if (raw.capture !== undefined) {
    keysOf("capture", Object.keys(raw.capture as object));
    for (const [k, v] of Object.entries(raw.capture as object)) if (typeof v !== "string") fail(at("capture"), `capture "${k}" must be a path such as json.id`);
  }
  const expectKeys = EXPECT_KEYS[kind];
  if (expectKeys) keysOf("expect", expectKeys);
  const schema = expect?.schema;
  if (schema !== undefined && !((typeof schema === "string" && schema) || isMapping(schema))) {
    fail(at("expect"), "`expect.schema` is a JSON Schema, or a file such as openapi.yaml#/components/schemas/Poll");
  }
  const grpcMethod = (kind === "stub" || kind === "received") && raw.grpc !== undefined;
  keysOf("when", grpcMethod ? GRPC_CONDITION_KEYS : HTTP_CONDITION_KEYS);
  if (raw.grpc !== undefined && (typeof raw.grpc !== "string" || !GRPC_METHOD.test(raw.grpc))) fail(at("grpc"), `\`grpc\` is a method written package.Service/Method, e.g. \`grpc: billing.v1.Billing/Charge\`; got ${JSON.stringify(raw.grpc)}`);
  if (raw.graphql !== undefined && kind !== "request" && (typeof raw.graphql !== "string" || !raw.graphql)) fail(at("graphql"), "`graphql` is the operation's name, e.g. `graphql: GetUser`");
  if ((raw.when as Record<string, unknown> | undefined)?.variables !== undefined && raw.graphql === undefined) fail(at("when"), "`when.variables` needs `graphql: <operation>`");
}
