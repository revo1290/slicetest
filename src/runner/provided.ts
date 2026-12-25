import type { ResolvedOptions } from "../config/config.js";
import type { MutationRun } from "../mutation/check.js";

declare module "vitest" {
  export interface ProvidedContext {
    slicetestOptions: ResolvedOptions;
    /** Why the global setup failed (a build, a migration, a container), or "": every file fails with it. */
    slicetestSetupError: string;
    /** Watch mode: set while the rebuild after a change to the app's source fails. */
    slicetestWatch: { buildError?: string };
    /** `--mutate`: null for an ordinary run. */
    slicetestMutation: MutationRun | null;
    /** `npx slicetest --repeats`: extra runs of every scenario. */
    slicetestRepeats?: number;
    slicetestDb: { adminUrl: string; template: string; prefix: string; coverageDir?: string; recordDir?: string; ciDir?: string; usageDir?: string; grpcCoverageDir?: string; startupDir?: string };
  }
}
