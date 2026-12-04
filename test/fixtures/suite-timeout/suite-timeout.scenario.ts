import { scenario } from "slicetest";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

scenario("runs past the suite's timeout", async () => {
  await sleep(1000);
});

scenario("sets its own timeout above it", async () => {
  await sleep(1000);
}, { timeout: 5000 });
