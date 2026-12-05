import { matchConditions, matchPath, type MatchOptions } from "./match.js";
import type { GrpcResponder, RecordedCall, Responder } from "./stub.js";

export interface Route {
  method: string;
  path: string | RegExp;
  pattern?: RegExp;
  paramNames: string[];
  match: MatchOptions;
  respond: Responder;
  /** Remaining answers; Infinity unless limited with times()/once(). */
  remaining: number;
  delayMs: number;
  fault?: "reset";
  hits: number;
  /** Shown instead of `method path` in diagnostics. */
  label?: string;
  /** Not reported when never called. */
  optional?: boolean;
  /** How a gRPC route answers (`respond` is unused). */
  grpc?: GrpcResponder;
}

/** How diagnostics name a route. */
export function routeLabel(r: Pick<Route, "label" | "method" | "path">) {
  return r.label ?? `${r.method} ${r.path}`;
}

/** The routes of one stub for one scenario, newest first: a later route wins over an earlier one. */
export class RouteTable {
  #routes: Route[] = [];

  add(route: Route) {
    this.#routes.unshift(route);
  }

  clear() {
    this.#routes = [];
  }

  [Symbol.iterator]() {
    return this.#routes[Symbol.iterator]();
  }

  /** The route that answers an HTTP call, with the `:name` parameters its path captured. */
  findHttp(call: RecordedCall): { route: Route; params: Record<string, string> } | undefined {
    for (const route of this.#routes) {
      if (route.remaining <= 0) continue;
      if (route.method !== "*" && route.method !== call.method) continue;
      const params = matchPath(route.path, route.pattern, call.path, route.paramNames);
      if (params && matchConditions(route.match, call)) return { route, params };
    }
    return undefined;
  }

  /** The route that answers a gRPC call: gRPC routes are registered under the path `/package.Service/Method`. */
  findGrpc(call: RecordedCall): Route | undefined {
    return this.#routes.find((r) => r.remaining > 0 && r.path === call.path && matchConditions(r.match, call));
  }

  /** Counts a call against the route that answers it. */
  consume(route: Route) {
    route.remaining--;
    route.hits++;
  }

  /** Routes that no call reached, except `optional()` ones, in the order they were registered. */
  unused() {
    return this.#routes.filter((r) => r.hits === 0 && !r.optional).map(routeLabel).reverse();
  }

  /** Human-readable list of the routes, for diagnostics. */
  describe() {
    return this.#routes.map((r) => {
      const limit = Number.isFinite(r.remaining + r.hits) ? ` (${r.hits}/${r.remaining + r.hits} used)` : "";
      const keys = Object.keys(r.match).filter((k) => !(k === "graphql" && r.label));
      const cond = keys.length ? ` + ${keys.join("/")} conditions` : "";
      return `${routeLabel(r)}${cond}${limit}`;
    });
  }
}
