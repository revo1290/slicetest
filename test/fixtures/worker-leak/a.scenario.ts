import { expect } from "vitest";
import { scenario } from "slicetest";

scenario("the app of a worker is running", async ({ http }) => {
  expect((await http.get("/")).text).toBe("ok");
  // What Windows does to every worker at the end of a run (TerminateProcess): no handler of the worker runs.
  if (process.env.SLICETEST_KILL_WORKER) process.kill(process.pid, "SIGKILL");
});
