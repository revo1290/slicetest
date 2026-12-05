import type { ProtoSchema } from "../protocols/grpc.js";
import { editDistance } from "../util/edit-distance.js";
import { conditionMismatch, matchPath, pathHint } from "./match.js";
import { routeLabel, type Route, type RouteTable } from "./routes.js";
import type { GrpcCall, RecordedCall } from "./stub.js";

/** How far a route is from answering a call: what differs, and a score that is lower the closer it is. */
interface Distance {
  reasons: string[];
  score: number;
}

/** `closest route POST /v1/charges: json.amount: expected 100, got "100"`; undefined without routes. */
function closest(routes: RouteTable, measure: (route: Route) => Distance): string | undefined {
  let best: (Distance & { route: Route }) | undefined;
  for (const route of routes) {
    const d = measure(route);
    if (d.reasons.length === 0 && route.remaining <= 0) {
      d.reasons.push(`the route already answered its ${route.hits} call(s) (once() / times())`);
      d.score += 0.5;
    }
    if (!best || d.score < best.score) best = { route, ...d };
  }
  if (!best) return undefined;
  return `closest route ${routeLabel(best.route)}: ${best.reasons.join("; ") || "matches now (registered after the call arrived?)"}`;
}

/** Why an HTTP `call` wasn't answered, measured against the route it came closest to. */
export function explainHttp(routes: RouteTable, call: RecordedCall) {
  return closest(routes, (route) => {
    const reasons: string[] = [];
    let score = 0;
    if (route.method !== "*" && route.method !== call.method) {
      reasons.push(`method is ${call.method}, the route takes ${route.method}`);
      score += 1;
    }
    if (!matchPath(route.path, route.pattern, call.path, route.paramNames)) {
      reasons.push(pathHint(route.path, call.path));
      score += 2 + (typeof route.path === "string" ? Math.min(editDistance(route.path, call.path) / 4, 3) : 1);
    }
    const why = conditionMismatch(route.match, call);
    if (why) {
      reasons.push(why);
      score += 1;
    }
    return { reasons, score };
  });
}

/** Why a gRPC `call` wasn't answered: an unknown method, else the route it came closest to. */
export function explainGrpc(routes: RouteTable, proto: ProtoSchema | undefined, call: RecordedCall, g: GrpcCall) {
  if (proto && !proto.method(g.method)) {
    const near = proto.closest(g.method);
    return `${g.method} is not a method in ${proto.label}${near ? `; closest: ${near}` : ""}`;
  }
  return closest(routes, (route) => {
    const reasons: string[] = [];
    let score = 0;
    const routeMethod = typeof route.path === "string" ? route.path.slice(1) : String(route.path);
    if (routeMethod !== g.method) {
      reasons.push(`method is ${g.method}, the route is ${routeMethod}`);
      score += 2 + Math.min(editDistance(routeMethod, g.method) / 4, 3);
    }
    const why = conditionMismatch(route.match, call);
    if (why) {
      reasons.push(why.replace(/^header /, "metadata "));
      score += 1;
    }
    return { reasons, score };
  });
}
