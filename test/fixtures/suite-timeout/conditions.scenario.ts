import { scenario } from "slicetest";

scenario.skipIf(true)("skipIf(true) is skipped", () => {
  throw new Error("should have been skipped");
});
scenario.skipIf(false)("skipIf(false) runs", () => {});
scenario.runIf(false)("runIf(false) is skipped", () => {
  throw new Error("should have been skipped");
});
scenario.runIf(true)("runIf(true) runs", () => {}, { tags: ["x"] });
