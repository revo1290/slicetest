import { expect, test } from "vitest";
import { formatReport, type RequestReport } from "../../src/reporting/session-report.js";

test("many subdomains reached for real are listed as one pattern, as refused ones are", () => {
  const hosts = ["a", "b", "c", "d"].map((t) => `${t}.connpass.com`);
  const report: RequestReport = { request: { method: "GET", path: "/" }, notes: [], changes: {}, stubCalls: [], stubErrors: [], contract: [], mail: [], unstubbedHosts: hosts, blockedHosts: [], exits: [], output: { app: "", services: {} } };
  expect(formatReport(report)).toContain("(sent to the real host):\n  *.connpass.com (4 hosts: a.connpass.com, b.connpass.com, c.connpass.com, …)\n");
});
