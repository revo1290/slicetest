import { expect, test } from "vitest";
import { collapseRepeats } from "../../src/reporting/call-format.js";

test("the same call over and over is one line with a count, in the order the calls came", () => {
  expect(collapseRepeats(["  a: GET /x → 200", "  a: GET /x → 200", "  a: GET /x → 200", "  b: GET /y → 200", "  a: GET /x → 200"])).toEqual([
    "  a: GET /x → 200  (×3)",
    "  b: GET /y → 200",
    "  a: GET /x → 200",
  ]);
});

test("the count goes on the call's line, not after the lines that explain it", () => {
  const call = "  s: POST /v1 → 501\n    closest route POST /v2";
  expect(collapseRepeats([call, call])).toEqual(["  s: POST /v1 → 501  (×2)\n    closest route POST /v2"]);
});
