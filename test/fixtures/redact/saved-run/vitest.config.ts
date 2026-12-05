import path from "node:path";
import { defineConfig } from "vitest/config";
import { loadConfigFile, slicetest } from "../../../../src/vitest.js";

// Replays what `session save` wrote (test/integration/redact-session.test.ts).
const root = path.dirname(import.meta.dirname);
export default defineConfig({ root, plugins: [slicetest(loadConfigFile(root, "slicetest.config.yaml"))], test: { include: ["saved/*.scenario.yaml"] } });
