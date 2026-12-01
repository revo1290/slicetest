import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { scenario } from "slicetest";

scenario("the run is killed while its local server is running", async ({ db }) => {
  const [{ data_directory }] = await db.query<{ data_directory: string }>("SELECT current_setting('data_directory') AS data_directory");
  const pid = readFileSync(path.join(data_directory, "postmaster.pid"), "utf8").split(/\r?\n/)[0];
  // Tells the test which server to look for once the run is gone.
  writeFileSync(new URL("server.log", import.meta.url), `${pid}\n${path.dirname(data_directory)}\n`);
  // The run's main process, where the server was started: killed without running any handler.
  process.kill(process.ppid, "SIGKILL");
  await new Promise((r) => setTimeout(r, 10_000));
});
