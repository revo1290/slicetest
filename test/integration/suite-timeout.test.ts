import { expect, test } from "vitest";
import { runFixture } from "../support/run-fixture.js";

test("`timeout` in the config is the default timeout of a scenario, and a scenario's own timeout wins over it", async () => {
  const { tests } = await runFixture("suite-timeout");
  expect(tests.get("runs past the suite's timeout")).toMatchObject({ status: "failed" });
  // Not the message: Vitest 4 reports a timeout as a bare STACK_TRACE_ERROR. The scenario sleeps 1 s, so only the 300 ms limit fails it.
  expect(tests.get("sets its own timeout above it")).toMatchObject({ status: "passed" });
});

test("a timeout given to Vitest itself wins over the config's", async () => {
  const { tests } = await runFixture("suite-timeout", { args: ["--testTimeout", "3000"] });
  expect(tests.get("runs past the suite's timeout")).toMatchObject({ status: "passed" });
});

test("scenario.skipIf and scenario.runIf register a scenario that is skipped, or runs, by a condition", async () => {
  const { tests } = await runFixture("suite-timeout");
  expect(tests.get("skipIf(true) is skipped")!.status).toBe("skipped");
  expect(tests.get("runIf(false) is skipped")!.status).toBe("skipped");
  expect(tests.get("skipIf(false) runs")!.status).toBe("passed");
  expect(tests.get("runIf(true) runs")!.status).toBe("passed");
});

test("YAML skipIf and runIf skip a scenario by an environment variable, and the others run", async () => {
  const { tests } = await runFixture("suite-timeout", { env: { SLICETEST_FIXTURE_FLAG: "yes" } });
  expect(tests.get("yaml runIf unset is skipped")!.status).toBe("skipped");
  expect(tests.get("yaml skipIf set is skipped")!.status).toBe("skipped");
  expect(tests.get("yaml runIf equals runs")!.status).toBe("passed");
  expect(tests.get("yaml skipIf unset runs")!.status).toBe("passed");
});

test("a YAML scenario with skip and only is skipped, as `slicetest list` shows it, and doesn't focus the file", async () => {
  const { tests } = await runFixture("suite-timeout");
  expect(tests.get("yaml skip with only is skipped")!.status).toBe("skipped");
  expect(tests.get("yaml skipIf unset runs")!.status).toBe("passed");
});
