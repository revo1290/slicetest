/**
 * The test file `npx slicetest session start` runs: one scenario that lasts until `session stop`,
 * so the session gets the same app, database and stubs as a run.
 */
import { inject } from "vitest";
import { currentRuntime, scenario } from "../runner/scenario.js";
import { SESSION_ENV, runSession, type SessionSetup } from "./session.js";
import "../runner/provided.js";

const setup = JSON.parse(process.env[SESSION_ENV] ?? "null") as SessionSetup | null;
if (!setup) throw new Error("slicetest: this file is run by `npx slicetest session start`");
// Before the app starts (in beforeAll), so the control token isn't passed on to it.
delete process.env[SESSION_ENV];

scenario("slicetest session", () => runSession(currentRuntime()!, inject("slicetestOptions"), setup), 24 * 60 * 60 * 1000);
