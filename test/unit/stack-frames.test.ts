import { afterEach, expect, test } from "vitest";
import { userFrames } from "../../src/runner/stack-frames.js";

afterEach(() => delete process.env.SLICETEST_DEBUG);

const keep = userFrames("/pkg/slicetest/dist");

test("frames of slicetest, Vitest and Node are dropped, a user's own file next to slicetest's directory stays", () => {
  const error = { name: "Error", message: "slicetest: bad" };
  expect(keep(error, { file: "/pkg/slicetest/dist/runner/x.js" })).toBe(false);
  expect(keep(error, { file: "node:internal/process" })).toBe(false);
  expect(keep(error, { file: "/app/node_modules/vitest/dist/x.js" })).toBe(false);
  expect(keep(error, { file: "/pkg/slicetest/dist-user/app.ts" })).toBeUndefined();
  expect(keep(error, { file: "/app/test/a.test.ts" })).toBeUndefined();
});

test("a TypeError that isn't a slicetest message keeps every frame, and SLICETEST_DEBUG keeps them all", () => {
  expect(keep({ name: "TypeError", message: "x is undefined" }, { file: "/pkg/slicetest/dist/a.js" })).toBeUndefined();
  process.env.SLICETEST_DEBUG = "1";
  expect(keep({ name: "Error", message: "slicetest: bad" }, { file: "/pkg/slicetest/dist/a.js" })).toBeUndefined();
});
