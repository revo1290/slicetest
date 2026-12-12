import { afterAll, beforeAll, inject } from "vitest";
import { setRuntime } from "./scenario.js";
import { Runtime } from "./runtime.js";
import { Redactor } from "../reporting/redact.js";
import { flushYamlFailures } from "../reporting/ci.js";
import "./provided.js";
import "../assertions/matchers.js";

let runtime: Runtime | undefined;
// With app.scope "worker" the runtime outlives the file: Vitest runs this worker's next
// files in the same module state (isolate: false), and the processes go when it exits.
const shared = globalThis as { __slicetestRuntime?: Promise<Runtime> };

beforeAll(async () => {
  const options = inject("slicetestOptions");
  const setupError = inject("slicetestSetupError");
  if (setupError) throw new Error(setupError);
  const buildError = inject("slicetestWatch")?.buildError;
  if (buildError) throw new Error(buildError);
  try {
    if (options.app.scope === "worker") {
      const starting = (shared.__slicetestRuntime ??= Runtime.start(options, inject("slicetestDb")));
      starting.catch(() => {
        if (shared.__slicetestRuntime === starting) shared.__slicetestRuntime = undefined;
      });
      runtime = await starting;
    } else {
      runtime = await Runtime.start(options, inject("slicetestDb"));
    }
  } catch (e) {
    // An app that didn't start comes with its output.
    Redactor.from(options.redact).error(e);
    throw e;
  }
  setRuntime(runtime);
});

afterAll(async () => {
  await flushYamlFailures();
  setRuntime(undefined);
  if (inject("slicetestOptions").app.scope === "worker") await runtime?.flush();
  else await runtime?.stop();
});
