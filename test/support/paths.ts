import path from "node:path";

export const repoRoot = path.resolve(import.meta.dirname, "../..");
export const fixtures = path.join(repoRoot, "test/fixtures");
