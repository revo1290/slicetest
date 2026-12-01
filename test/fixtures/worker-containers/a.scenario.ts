import { writeFileSync } from "node:fs";
import { scenario } from "slicetest";

scenario("the container of a worker is running", async ({ container }) => {
  // A container's hostname is its short id; tells the test which container to look for.
  writeFileSync(new URL("container.log", import.meta.url), (await container("cache").exec(["hostname"])).trim());
  // What Windows does to every worker at the end of a run (TerminateProcess): no handler of the worker runs.
  process.kill(process.pid, "SIGKILL");
});
