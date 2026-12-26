import path from "node:path";
import type { TestModule, Vitest } from "vitest/node";
import type { Redactor } from "../reporting/redact.js";
import type { RunFailure } from "../reporting/ci.js";

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
/** The `file:line (scenario, step …)` that a failed YAML step puts before its message. */
const YAML_STEP = /^(?:.+\.scenario\.ya?ml):(\d+) \((.+)\)\n([\s\S]*)$/;

type Errors = readonly { message: string; stacks?: { file: string; line: number }[] }[];

function failure(module: TestModule, scenario: string, errors: Errors, declared: number | undefined, redactor: Redactor): RunFailure {
  const [error] = errors;
  const message = redactor.text(plain(error?.message ?? "failed"));
  const step = YAML_STEP.exec(message);
  const frame = error?.stacks?.find((s) => path.resolve(s.file) === path.resolve(module.moduleId));
  return {
    file: path.resolve(module.moduleId),
    line: Number(step?.[1] ?? frame?.line ?? declared ?? 1),
    scenario: redactor.text(scenario),
    message: step ? step[3]! : message,
  };
}

/** What failed in the run, once it has ended: scenarios, and files that failed before theirs ran. `project`: only its files. */
export function runFailures(vitest: Vitest, redactor: Redactor, project?: string): RunFailure[] {
  const modules = vitest.state.getTestModules().filter((m) => project === undefined || m.project.name === project);
  return modules.flatMap((module) => {
    const errors = module.errors();
    return [
      ...(errors.length ? [failure(module, path.basename(module.moduleId), errors, undefined, redactor)] : []),
      ...[...module.children.allTests("failed")].map((t) => failure(module, t.fullName, t.result().errors ?? [], t.location?.line, redactor)),
    ];
  });
}
