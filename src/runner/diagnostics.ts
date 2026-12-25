import { summarizeHosts } from "../network/host-routing.js";
import { collapseRepeats, formatGrpcCall, formatStubCall } from "../reporting/call-format.js";
import { formatChanges } from "../database/db.js";
import { formatHistory, pendingRequests } from "../protocols/http.js";
import { passedLine, type ScenarioView } from "./scenario-view.js";

/** What happened during the current scenario, printed when it fails. */
export async function diagnostics(view: ScenarioView) {
  const sections: string[] = [];
  // A request the app never answered: it may be on its way out (a Spring runner that failed after the port
  // opened). Wait for its exit, and show what it printed before the scenario, where the cause usually is.
  const waiting = pendingRequests(view.http);
  const unanswered = waiting.length > 0 || view.http.history.some((r) => !r.status);
  if (unanswered) await Promise.all(view.processes.map((p) => p.settle()));
  for (const p of view.processes) {
    const exit = p.exited;
    if (exit) sections.push(`the ${p.label} exited (code ${exit.code}, signal ${exit.signal}); it will be restarted for the next scenario`);
  }
  const thrown = view.checks.handlerErrors({ location: true });
  if (thrown.length > 0) sections.push(`stub replies that threw:\n${thrown.join("\n")}`);
  const unmatched = view.checks.unmatched();
  if (unmatched.length > 0) sections.push(`stub calls with no matching route:\n${unmatched.join("\n")}`);
  const unused = view.checks.unusedRoutes();
  if (unused.length > 0) sections.push(`stub routes the app never called:\n${unused.join("\n")}`);
  const chaos = [...view.stubs.values()].map((s) => s.describeChaos()).filter((c) => c !== undefined);
  if (chaos.length > 0) sections.push(chaos.join("\n"));
  const contract = view.contractViolations();
  if (contract.length > 0) sections.push(`${view.checks.contractLabel()}:\n${contract.map((c) => `  ${c}`).join("\n")}`);
  const history = view.http.history.map((r) => ({ ...r, url: view.redactor.url(r.url), text: view.redactor.body(r.text) }));
  // A request the scenario's timeout cut off has no response to list, and is the one to look at.
  const stillOut = waiting.map((r) => `  ${r.method} ${view.redactor.url(r.url)} → no answer yet (${r.waitedMs}ms)`);
  if (history.length + stillOut.length > 0) sections.push(["requests to the app:", ...(history.length > 0 ? [formatHistory(history)] : []), ...stillOut].join("\n"));
  sections.push(...view.extensionDiagnostics());
  if (view.grpc?.calls.length) sections.push(`gRPC calls to the app:\n${view.grpc.calls.map((c) => formatGrpcCall(view.redactor.value({ ...c }))).join("\n")}`);
  const stubCalls = [...view.stubs.values()].flatMap((s) => s.calls().map((c) => `  ${s.name}: ${formatStubCall({ ...c, body: view.redactor.body(c.body) })}`));
  if (stubCalls.length > 0) sections.push(`stub calls during this scenario:\n${collapseRepeats(stubCalls).join("\n")}`);
  if (view.hasDatabase) try {
    const changes = formatChanges(view.redactor.changes(await view.db.changesSinceStart()));
    sections.push(changes ? `database changes during this scenario:\n${changes}` : "database changes during this scenario: (none)");
  } catch (e) {
    sections.push(`database changes during this scenario: unavailable (${(e as Error).message})`);
  }
  if (view.mailbox) sections.push(view.mailbox.describe());
  if (view.interceptor?.blocked.size) {
    sections.push(`calls refused by \`offline\` (no stub answers these hosts; add them to a stub's \`hosts\`):\n${summarizeHosts(view.interceptor.blocked).map((h) => `  ${h}`).join("\n")}`);
  }
  if (view.interceptor?.passedThrough.size) {
    sections.push(`outbound calls to hosts no stub intercepts (sent to the real host; add them to a stub's \`hosts\` to answer them):\n${summarizeHosts([...view.interceptor.passedThrough].map((h) => passedLine(view, h))).map((h) => `  ${h}`).join("\n")}`);
  }
  if (view.queryLog) {
    const q = view.queryLog.queries();
    const top = q.shapes().slice(0, 5).map((s) => `  ${s.count > 1 ? `×${s.count} ` : ""}${s.sql.length > 160 ? `${s.sql.slice(0, 157)}...` : s.sql}`);
    sections.push(q.length ? `SQL the app ran during this scenario (${q.length} statements, most frequent first):\n${top.join("\n")}` : "SQL the app ran during this scenario: (none)");
  }
  const logs = view.app.scenarioLogs();
  const earlier = unanswered ? linesBefore(view.app.logs(), logs, 40) : "";
  if (earlier) sections.push(`app output before this scenario (a request got no answer; the last lines it printed earlier):\n${earlier}`);
  sections.push(logs ? `app output during this scenario:\n${logs}` : "app output during this scenario: (none)");
  for (const [name, service] of view.services) {
    const out = service.scenarioLogs();
    sections.push(out ? `service ${name} output during this scenario:\n${out}` : `service ${name} output during this scenario: (none)`);
  }
  // Last, over everything: what the app printed, SQL, mail and the mismatches name values as text.
  return view.redactor.text(sections.join("\n\n"));
}

/** The last `n` lines of `all` (the app's recent output) that come before `scenario`, its last lines. */
function linesBefore(all: string, scenario: string, n: number) {
  const before = scenario ? all.slice(0, Math.max(0, all.length - scenario.length - 1)) : all;
  return before ? before.split("\n").slice(-n).join("\n") : "";
}
