import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { machineProbes } from "../../src/database/db-server.js";
import { alive, describeLeft } from "../support/processes.js";
import { runFailingFixture, runFixture } from "../support/run-fixture.js";
import { fixtures } from "../support/paths.js";

const pidFile = path.join(fixtures, "worker-leak/pid.log");

async function expectGone(pid: number) {
  for (let i = 0; i < 150 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  const left = alive(pid);
  const why = left ? describeLeft([pid]) : "";
  if (left) process.kill(pid, "SIGKILL");
  expect(left, `app process ${pid} was still running after the run:\n${why}`).toBe(false);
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

// The local-server CI jobs have no Linux container runtime. Ryuk could clean up a leak independently of slicetest.
// A machine with a docker CLI and no daemon fails here too, but CI must not skip it: a broken runtime there is a failure.
const runtimeAnswers = await machineProbes.containerRuntime().then(() => true, () => false);
const withoutContainers = process.platform === "win32" || process.env.SLICETEST_DB_SERVER === "local" || (!runtimeAnswers && !process.env.CI);
test.skipIf(withoutContainers)("a container of an app.scope: worker run doesn't outlive a worker that is killed without running its handlers", async () => {
  const output = await runFailingFixture("worker-containers", { TESTCONTAINERS_RYUK_DISABLED: "true" });
  expect(output).toContain("Worker exited unexpectedly");
  const id = (await readFile(path.join(fixtures, "worker-containers/container.log"), "utf8")).trim();
  const running = () => spawnSync("docker", ["inspect", "--format", "{{.State.Running}}", id], { encoding: "utf8" }).stdout.trim() === "true";
  for (let i = 0; i < 150 && running(); i++) await new Promise((r) => setTimeout(r, 100));
  const left = running();
  if (left) spawnSync("docker", ["rm", "-f", id]);
  expect(left, `container ${id} was still running after the run`).toBe(false);
}, 120_000);
