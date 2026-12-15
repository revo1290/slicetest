import { randomUUID } from "node:crypto";
import { rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Engine } from "../database/drivers/index.js";
import { summarizeHosts } from "../network/host-routing.js";
import { appSpecFile, OpenApiSpec } from "../protocols/openapi.js";
import type { Recorder } from "../stubs/recording.js";
import type { RecordedCall, Stub } from "../stubs/stub.js";

/** What answers a stub's calls that no registered route matches: a recording of the real service, then (`autoReply`) an answer made up from its spec. */
export function wireFallbacks(stubs: Map<string, Stub>, recorders: Map<string, Recorder>, autoReply: string[], specs: Map<string, OpenApiSpec>, clerk?: { stub: string; keys: () => unknown }) {
  for (const [name, stub] of stubs) {
    const recorder = recorders.get(name);
    // Clerk verifies a token with keys from its Backend API, and a YAML scenario has no way to name the issuer's.
    const keys = (call: RecordedCall) => (name === clerk?.stub && call.method === "GET" && call.path === "/v1/jwks" ? { body: clerk.keys() } : undefined);
    if (stub.proto) {
      const auto = autoReply.includes(name);
      if (!recorder && !auto) continue;
      const proto = stub.proto;
      // autoReply on a gRPC stub: the method's output with every field at its default.
      stub.grpcFallback(async (call, method) => (await recorder?.answerGrpc(call, method, proto)) ?? (auto ? (method.serverStreaming ? { stream: [] } : { message: {} }) : undefined), recorder?.hint());
      continue;
    }
    const spec = autoReply.includes(name) ? specs.get(name) : undefined;
    if (!recorder && !spec && name !== clerk?.stub) continue;
    stub.fallback(async (call) => keys(call) ?? (await recorder?.answer(call)) ?? spec?.exampleResponse(call.method, call.path), recorder?.hint());
  }
}

/** One database per vitest worker, cloned from the migrated template and reused across its test files. */
export async function ensureWorkerDatabase(engine: Engine, adminUrl: string, template: string, prefix: string) {
  const name = `${prefix}_w${process.env.VITEST_POOL_ID ?? process.pid}`;
  const admin = await engine.admin(adminUrl);
  try {
    if (!(await admin.databases(name)).includes(name)) await admin.clone(template, name);
    return admin.urlFor(name);
  } finally {
    await admin.close();
  }
}

/** The app's own spec, served at `route` (springdoc's /v3/api-docs, FastAPI's /openapi.json, …). */
export async function fetchAppSpec(appUrl: string, route: string, coverageDir?: string) {
  let text: string;
  try {
    const res = await fetch(new URL(route, appUrl));
    if (!res.ok) throw new Error(`it answered ${res.status}`);
    text = await res.text();
  } catch (e) {
    throw new Error(`slicetest: openapi.fromApp: couldn't get the spec from GET ${route}: ${(e as Error).message}`);
  }
  const spec = OpenApiSpec.parse(text, `GET ${route}`);
  if (coverageDir) {
    const file = appSpecFile(coverageDir);
    const pending = `${file}.${randomUUID()}`;
    // Not a plain rename: Windows refuses (EPERM/EBUSY) one onto a file another worker published or is reading.
    try {
      await writeFile(pending, text);
      await rename(pending, file).catch(async (e) => {
        if (!(await stat(file).then(() => true, () => false))) throw e;
      });
    } finally {
      await rm(pending, { force: true }).catch(() => {});
    }
  }
  return spec;
}

/** Hosts package managers download from: a build tool fetching dependencies while it starts the app. */
const REGISTRIES = /(^|\.)(maven\.apache\.org|repo1\.maven\.org|plugins\.gradle\.org|services\.gradle\.org|registry\.npmjs\.org|registry\.yarnpkg\.com|proxy\.golang\.org|sum\.golang\.org|pypi\.org|files\.pythonhosted\.org|crates\.io|rubygems\.org)$/;

export function blockedHint(hosts: string[]) {
  const message = `slicetest: offline: the app tried to reach ${summarizeHosts(hosts).join(", ")}, which no stub answers. Add ${hosts.length > 1 ? "them" : "it"} to a stub's \`hosts\` (or remove \`offline\`).`;
  const registries = hosts.filter((h) => REGISTRIES.test(h));
  if (registries.length === 0) return message;
  return `${message}\n${registries.join(", ")} ${registries.length > 1 ? "are package registries" : "is a package registry"}: the command that starts the app (gradle bootRun, mvn spring-boot:run, go run, …) is downloading dependencies, through slicetest's proxy. Download them in \`app.build\` (./gradlew bootJar, mvn package), or start a built artifact (java -jar).`;
}

/** Tables that hold more rows once the app is up than when its database was cloned from the template: rows the first reset empties. */
export function rowsWrittenAtStartup(before: Map<string, number>, after: Map<string, number>) {
  return [...after].filter(([table, n]) => n > (before.get(table) ?? 0)).map(([table, n]) => [table, n - (before.get(table) ?? 0)] as const);
}

/**
 * Says once per run (the marker file is created by the first worker only) that rows written at start-up are emptied
 * before every scenario. Without `markerDir`, a session or a recorder, it says so each time it starts the app.
 * Returns what it said.
 */
export async function noteStartupRows(rows: (readonly [string, number])[], markerDir?: string) {
  if (!rows.length) return undefined;
  if (markerDir) {
    const claimed = await writeFile(path.join(markerDir, "startup-rows"), "", { flag: "wx" }).then(
      () => true,
      // Any other failure (the directory is gone) still prints: a notice is not worth a worker that won't start.
      (e: NodeJS.ErrnoException) => e.code !== "EEXIST",
    );
    if (!claimed) return undefined;
  }
  const shown = rows.slice(0, 5).map(([table, n]) => `${table}: ${n}`).join(", ");
  const notice = `slicetest: the app wrote rows at start-up (${shown}${rows.length > 5 ? ", …" : ""}). They are emptied before every scenario; put them in db.seed, or keep the table with db.keep.`;
  process.stderr.write(`${notice}\n`);
  return notice;
}
