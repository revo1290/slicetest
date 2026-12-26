import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { runSessionAction, sessionFile } from "../../src/session/session-cli.js";

test("a query that couldn't be held to reading says so after its rows", async () => {
  const note = "slicetest: this ran as the database's own user";
  const server = http.createServer((_req, res) => res.end(JSON.stringify({ rows: [{ n: 1 }], note }))).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const root = await mkdtemp(path.join(os.tmpdir(), "slicetest-note-"));
  try {
    await mkdir(path.dirname(sessionFile(root)), { recursive: true });
    await writeFile(sessionFile(root), JSON.stringify({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: "t" }));
    const done = await runSessionAction(path.join(root, "slicetest.config.yaml"), { command: "db", sql: "SELECT 1", readOnly: true });
    expect(done.text).toBe(`{"n":1}\n${note}\n`);
    expect(done.value).toEqual({ rows: [{ n: 1 }], note });
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
