// A config file that isn't valid YAML, or isn't a mapping, is reported with its path by every command that reads it, against dist/.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const cli = path.join(import.meta.dirname, "../..", "dist/cli.js");

function slicetest(dir, args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [cli, ...args], { cwd: dir, env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" }, timeout: 120_000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, output: `${stdout}\n${stderr}` });
    });
  });
}

const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-config-errors-"));
try {
  const config = path.join(dir, "slicetest.config.yaml");
  await writeFile(path.join(dir, "s.har"), "{}");
  const commands = [[], ["list"], ["gen", "--spec", "x.yaml"], ["import", "s.har"], ["record"], ["doctor"], ["session", "start"]];
  for (const [text, want] of [
    ["app: { command: node app.mjs\n", `${config} is not valid YAML`],
    ["- a\n- b\n", `${config} must be a mapping of options (app, db, stubs, …), not a list`],
  ]) {
    await writeFile(config, text);
    for (const args of commands) {
      const r = await slicetest(dir, args);
      const name = `slicetest ${args.join(" ")}`.trim();
      if (r.code !== 1 || !r.output.includes(want)) throw new Error(`${name} with ${JSON.stringify(text.slice(0, 12))}: expected exit 1 and "${want}", got exit ${r.code}\n--- output ---\n${r.output}`);
    }
  }
  console.log("config errors: every command names the file");
} finally {
  await rm(dir, { recursive: true, force: true });
}
