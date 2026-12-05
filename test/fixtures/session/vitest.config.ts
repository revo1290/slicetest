import { defineConfig } from "vitest/config";
import { slicetest } from "../../../src/vitest.js";

// Replays what `session save` wrote (test/integration/session.test.ts).
export default defineConfig({ plugins: [slicetest()], test: { include: ["scenarios/*.scenario.yaml"] } });
