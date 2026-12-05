// `slicetest mcp` end to end, against dist/: an MCP client over stdio starts a session, sends a
// request, saves it, stops the session, and the saved scenario replays with `slicetest`.
import { execFile } from "node:child_process";
import { readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = path.join(import.meta.dirname, "../..");
const cli = path.join(root, "dist/cli.js");
const config = path.join(root, "test/fixtures/record/slicetest.config.yaml");
const out = path.join(root, "test/fixtures/record/recorded/mcp.scenario.yaml");
await rm(path.dirname(out), { recursive: true, force: true });

const client = new Client({ name: "mcp-dist", version: "1" });
// The SDK passes a server only a few variables (PATH, HOME, …) unless told; the job's SLICETEST_DB_SERVER must reach it.
await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "mcp", "--config", config], cwd: root, env: { ...process.env }, stderr: "inherit" }));
const call = async (name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content.map((c) => c.text).join("");
  if (res.isError) throw new Error(`${name} failed:\n${text}`);
  return text;
};
const check = (cond, what, output) => {
  if (!cond) throw new Error(`mcp: ${what}\n--- output ---\n${output}`);
};

let started = false;
try {
  const { tools } = await client.listTools();
  check(tools.length === 9 && tools.every((t) => t.name.startsWith("session_")), "the session tools are listed", JSON.stringify(tools.map((t) => t.name)));
  const start = await call("session_start");
  started = true;
  check(start.startsWith("Session running."), "session_start waits for the app", start);
  // The control token runs requests and SQL: its files are the owner's alone (Windows has no such bits).
  if (process.platform !== "win32") {
    const cache = path.join(path.dirname(config), "node_modules/.cache/slicetest");
    for (const f of ["session.json", "session.log"]) {
      const mode = (await stat(path.join(cache, f))).mode & 0o777;
      check((mode & 0o077) === 0, `${f} is readable by its owner only`, mode.toString(8));
    }
  }
  const report = await call("session_request", { method: "POST", path: "/polls", json: { title: "Dogs or cats?", a: "Dogs", b: "Cats" } });
  check(/^POST \/polls → 201/.test(report) && report.includes("polls: 1 inserted") && report.includes("slack: POST /hook → 200"), "the report comes back", report);
  const saved = await call("session_save", { name: "mcp", out: path.relative(path.dirname(config), out) });
  check(saved.includes("1 request(s)"), "session_save writes the scenario", saved);
} finally {
  if (started) await call("session_stop");
  await client.close();
}

const yaml = await readFile(out, "utf8");
await promisify(execFile)(process.execPath, [cli, "--config", config, out], { cwd: root }).catch((e) => {
  throw new Error(`replaying the saved session failed:\n${e.stdout}\n${e.stderr}\n--- scenario ---\n${yaml}`);
});
await rm(path.dirname(out), { recursive: true, force: true });
console.log("mcp: started a session over stdio, reported a request, saved and replayed it");
