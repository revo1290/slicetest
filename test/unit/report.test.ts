import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "vitest";
import { clip, readRecords, renderReport, writeRecord, type ScenarioRecord } from "../../src/reporting/report.js";

const record = (over: Partial<ScenarioRecord> = {}): ScenarioRecord => ({
  file: "orders.scenario.yaml",
  name: "places an order",
  status: "passed",
  durationMs: 120,
  startedAt: "2026-12-07T00:00:00.000Z",
  events: [],
  db: {},
  mail: [],
  ...over,
});
const NOW = new Date("2026-12-07T01:02:03.000Z");

const dirs: string[] = [];
afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));
const temp = async () => {
  const d = await mkdtemp(path.join(os.tmpdir(), "slicetest-report-unit-"));
  dirs.push(d);
  return d;
};

test("text from the app and the stubs is escaped wherever it lands, so a response can't script the page", () => {
  const evil = '<script>alert("x")</script><img src=x onerror=alert(1)>';
  const html = renderReport(
    [
      record({
        name: evil,
        status: "failed",
        error: evil,
        diagnostics: evil,
        appOutput: evil,
        events: [{ kind: "http", at: 0, duration: 5, target: evil, title: `GET /${evil}`, outcome: evil, ok: false, request: { headers: { [evil]: evil }, body: evil }, response: { body: JSON.stringify({ [evil]: evil }) }, notes: [evil] }],
        db: { [evil]: { inserted: [{ a: evil }], updated: [], deleted: [] } },
        mail: [{ from: "a@b.c", to: [evil], subject: evil, text: evil }],
      }),
    ],
    "0.0.0",
    NOW,
  );
  // The page's own script is the only one, and no tag or attribute came from the data.
  expect(html.match(/<script/gi)).toHaveLength(1);
  expect(html).not.toContain("<img");
  expect(html).not.toContain("onerror=alert(1)>");
  expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
});

test("the policy allows exactly the page's own script", () => {
  const html = renderReport([record()], "0.0.0", NOW);
  // Not a regex over HTML: the page writes its one script in lower case, and the test reads it as the page does.
  const open = html.indexOf("<script>") + "<script>".length;
  const script = html.slice(open, html.lastIndexOf("</script>"));
  const hash = createHash("sha256").update(script).digest("base64");
  expect(html).toContain(`script-src 'sha256-${hash}'`);
  expect(html).toContain("default-src 'none'");
});

test("the summary counts what ran, and the title says whether anything failed", () => {
  const html = renderReport([record(), record({ name: "b", status: "failed", error: "boom" }), record({ name: "c" })], "1.2.3", NOW);
  expect(html).toContain("<title>slicetest report: 1 failed</title>");
  expect(html).toContain("<b>3</b><br>scenarios");
  expect(html).toContain('<b style="color:var(--ok)">2</b><br>passed');
  expect(html).toContain("slicetest 1.2.3");
  expect(renderReport([record()], "1.2.3", NOW)).toContain("<title>slicetest report: all passed</title>");
  expect(renderReport([], "1.2.3", NOW)).toContain("No scenario has run.");
});

test("failures are open and passes closed, and a failure's status is a word and not only a colour", () => {
  const html = renderReport([record({ name: "ok" }), record({ name: "bad", status: "failed", error: "boom" })], "0", NOW);
  expect(html).toMatch(/<details class="scenario passed" id="s0" data-status="passed"[^>]*>(?!.* open>)/);
  expect(html).toMatch(/<details class="scenario failed" id="s1" data-status="failed"[^>]* open>/);
  expect(html).toContain("</span> failed</span>");
});

test("a call's bar sits where the call began, relative to the whole scenario", () => {
  const html = renderReport([record({ durationMs: 100, events: [{ kind: "http", at: 25, duration: 50, target: "app", title: "GET /", outcome: "200", ok: true }] })], "0", NOW);
  expect(html).toContain('style="left:25.00%;width:50.00%"');
});

test("long bodies are cut, and the cut says how much is missing", () => {
  expect(clip("a".repeat(30_000))).toMatch(/^a{20000}\n… 10000 more characters$/);
  expect(clip("short")).toBe("short");
});

test("a scenario run twice keeps one record; unreadable files are skipped", async () => {
  const dir = await temp();
  await writeRecord(dir, record());
  await writeRecord(dir, record({ status: "failed", error: "again" }));
  await writeRecord(dir, record({ name: "another" }));
  await writeFile(path.join(dir, "data", "cut-short.json"), '{"file": "x.yaml", "na');
  const records = await readRecords(dir);
  expect(records.map((r) => [r.name, r.status])).toEqual([["another", "passed"], ["places an order", "failed"]]);
  expect((await readdir(path.join(dir, "data"))).filter((f) => f.endsWith(".tmp"))).toEqual([]);
});
