import type { ResolvedOptions } from "../config/config.js";

declare module "vitest" {
  export interface ProvidedContext {
    slicetestOptions: ResolvedOptions;
    /** Watch mode: set while the rebuild after a change to the app's source fails. */
    /** Why the global setup failed (a build, a migration, a container), or "": every file fails with it. */
    slicetestSetupError: string;
    slicetestWatch: { buildError?: string };
    slicetestDb: { adminUrl: string; template: string; prefix: string; coverageDir?: string; recordDir?: string; ciDir?: string; usageDir?: string; grpcCoverageDir?: string; startupDir?: string };
  }
}
