import type { App } from "../environment/app.js";
import type { Db } from "../database/db.js";
import type { Interceptor } from "../network/intercept.js";
import type { QueryLog } from "../database/query-log.js";
import type { Redactor } from "../reporting/redact.js";
import type { HttpClient } from "../protocols/http.js";
import type { GrpcClient } from "../protocols/grpc-client.js";
import type { Mailbox } from "../stubs/mail.js";
import type { Stub } from "../stubs/stub.js";
import type { StubChecks, Specs } from "./stub-checks.js";

/**
 * What the reports read from a running scenario. `app` and `http` are replaced when the app
 * restarts, so a holder reads them through the view each time instead of keeping them.
 */
export interface ScenarioView {
  readonly app: App;
  readonly services: ReadonlyMap<string, App>;
  /** The app, then every service. */
  readonly processes: App[];
  readonly http: HttpClient;
  readonly db: Db;
  readonly hasDatabase: boolean;
  readonly stubs: ReadonlyMap<string, Stub>;
  readonly specs: Specs;
  readonly checks: StubChecks;
  readonly redactor: Redactor;
  readonly grpc?: GrpcClient;
  readonly mailbox?: Mailbox;
  readonly queryLog?: QueryLog;
  readonly interceptor?: Interceptor;
  /** Responses from the app that don't match its OpenAPI spec, this scenario. */
  readonly contract: readonly string[];
  /** The app's responses against its spec, and the stubs' traffic against theirs. */
  contractViolations(): string[];
  /** The sections other entry points add to a failed scenario's output. */
  extensionDiagnostics(): string[];
}

/** A host the app reached for real, and why it couldn't be reached if it couldn't. */
export function passedLine(view: Pick<ScenarioView, "interceptor">, host: string) {
  const failure = view.interceptor?.failures.get(host);
  return failure ? `${host} (not reached: ${failure})` : host;
}
