import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { runFailingFixture, runFixture } from "./run-fixture.js";

const pidFile = path.join(import.meta.dirname, "fixtures/worker-leak/pid.log");

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function expectGone(pid: number) {
  for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  const left = alive(pid);
  if (left) process.kill(pid, "SIGKILL");
  expect(left, `app process ${pid} was still running after the run`).toBe(false);
}

test("an app.scope: worker app doesn't outlive the run when Vitest ends its worker", async () => {
  const run = await runFixture("worker-leak");
  expect(run.tests.get("the app of a worker is running")?.status).toBe("passed");
  await expectGone(Number(await readFile(pidFile, "utf8")));
}, 60_000);

test("an app.scope: worker app doesn't outlive a worker that is killed without running its handlers", async () => {
  const output = await runFailingFixture("worker-leak", { SLICETEST_KILL_WORKER: "1" });
  expect(output).toContain("Worker exited unexpectedly");
  await expectGone(Number(await readFile(pidFile, "utf8")));
}, 60_000);
