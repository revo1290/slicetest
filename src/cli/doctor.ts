import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";
import { parseConfigText } from "../config/config-file.js";
import { seedRows } from "../database/db.js";
import { resolveOptions, seedFiles, type ResolvedOptions, type SlicetestOptions } from "../config/config.js";
import { configureContainerRuntime, loadContainers } from "../environment/container-runtime.js";
import { lookedText, noServer } from "../database/db-server.js";
import { engineFor } from "../database/drivers/index.js";
import { findPostgres, imageMajor, lookedIn, serverUser, type PostgresInstall } from "../database/drivers/local-postgres.js";
import { connectVia, needsNetwork, trustedCertificates, Upstream, type ProxyServer } from "../network/network.js";
import { OpenApiSpec } from "../protocols/openapi.js";
import { prismaDatasourceEnv } from "./prisma.js";
import { installedVitest, loadVitest, vitestSupport } from "./vitest-support.js";

/**
 * `slicetest doctor`: everything a run needs, checked up front, each problem
 * with what to do about it. Meant for a first setup and for CI logs, where a
 * container runtime that isn't there otherwise shows up as a timeout.
 */
export interface Check {
  status: "ok" | "warn" | "fail";
  label: string;
  /** What was found, or what to do. */
  detail?: string;
}

/** Things that touch the machine, replaceable in tests. */
export interface Probes {
  containerRuntime(): Promise<string>;
  database(opts: ResolvedOptions, url: string): Promise<void>;
  command(name: string, args: string[]): Promise<string>;
  resolvePackage(name: string, from: string): boolean;
  /** The version of the Vitest a run would get; throws when it can't be loaded. */
  vitest(): Promise<string>;
  /** Where Playwright, resolved from the project, expects this browser's executable, and whether it is there. */
  browser(name: string, from: string): { executable: string; installed: boolean };
  /** The installed PostgreSQL a run would start (and as whom, under root), and where it was looked for. */
  localPostgres(preferMajor?: number): Promise<{ install?: PostgresInstall & { user?: string }; looked: string[] }>;
  /** Reach the proxy; with `target`, open a tunnel through it (which checks its credentials too). */
  proxy(server: ProxyServer, target: { host: string; port: number } | undefined, roots: readonly string[]): Promise<void>;
  /** The OS's trust store. */
  systemCertificates(): string[];
  /** Whether the container runtime has the image or can pull it, and its name after TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX. */
  image(name: string): Promise<{ name: string; pulled: boolean }>;
}

const exec = promisify(execFile);

export const machine: Probes = {
  async containerRuntime() {
    configureContainerRuntime();
    const { getContainerRuntimeClient } = await loadContainers(() => import("testcontainers"));
    const client = await withTimeout(getContainerRuntimeClient(), 15_000, "no answer from the container runtime");
    const { containerRuntime: rt } = client.info;
    return `${rt.operatingSystem} ${rt.serverVersion} at ${rt.host}`;
  },
  async database(opts, url) {
    const admin = await withTimeout((await engineFor(opts)).admin(url), 10_000, "connection timed out");
    await admin.close();
  },
  async command(name, args) {
    const { stdout, stderr } = await exec(name, args, { windowsHide: true, timeout: 10_000, shell: process.platform === "win32" });
    return (stdout || stderr).trim().split(/\r?\n/)[0]!;
  },
  async localPostgres(major) {
    const install = await findPostgres(major);
    const user = install && serverUser()?.name;
    return { install: install && { ...install, ...(user ? { user } : {}) }, looked: lookedIn() };
  },
  async proxy(server, target, roots) {
    if (target) {
      (await connectVia(server, target.host, target.port, roots, 10_000)).destroy();
      return;
    }
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        const socket = server.secure ? tls.connect({ host: server.host, port: server.port, ...(net.isIP(server.host) ? {} : { servername: server.host }), ca: [...roots] }) : net.connect(server.port, server.host);
        socket.once(server.secure ? "secureConnect" : "connect", () => {
          socket.destroy();
          resolve();
        });
        socket.once("error", reject);
      }),
      10_000,
      "no answer within 10s",
    );
  },
  systemCertificates() {
    const get = (tls as { getCACertificates?: (type: string) => string[] }).getCACertificates;
    return get ? get("system") : [];
  },
  async image(name) {
    configureContainerRuntime();
    const { getContainerRuntimeClient, ImageName } = await loadContainers(() => import("testcontainers"));
    const client = await withTimeout(getContainerRuntimeClient(), 15_000, "no answer from the container runtime");
    const image = ImageName.fromString(name);
    if (await client.image.exists(image)) return { name: image.string, pulled: false };
    await withTimeout(client.image.pull(image), 300_000, "the pull took longer than 5 minutes");
    return { name: image.string, pulled: true };
  },
  browser(name, from) {
    // From the project first, as resolvePackage looks, then from slicetest.
    const load = (req: NodeJS.Require) => req("playwright") as Record<string, { executablePath(): string }>;
    let pw: Record<string, { executablePath(): string }>;
    try {
      pw = load(createRequire(path.join(from, "noop.js")));
    } catch {
      pw = load(createRequire(import.meta.url));
    }
    const executable = pw[name]!.executablePath();
    return { executable, installed: existsSync(executable) };
  },
  async vitest() {
    const version = installedVitest.version();
    // A version too old is reported as such; loading it says nothing more.
    if (vitestSupport(version).status !== "fail") await loadVitest();
    return version;
  },
  resolvePackage(name, from) {
    try {
      createRequire(path.join(from, "noop.js")).resolve(`${name}/package.json`);
      return true;
    } catch {
      try {
        createRequire(import.meta.url).resolve(name);
        return true;
      } catch {
        return false;
      }
    }
  },
};

export async function doctor(configPath: string | undefined, probes: Probes = machine, env = process.env): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (status: Check["status"], label: string, detail?: string) => checks.push({ status, label, ...(detail ? { detail } : {}) });

  const major = Number(process.versions.node.split(".")[0]);
  add(major >= 20 ? "ok" : "fail", `Node.js ${process.versions.node}`, major >= 20 ? undefined : "slicetest needs Node.js 20 or later");
  await checkVitest(add, probes);

  if (!configPath || !existsSync(configPath)) {
    add("warn", "no slicetest.config.yaml", "checked the machine only. `npx slicetest init` writes a config; with the Vitest plugin, pass the same options to --config as YAML to check them");
    await checkContainerRuntime(add, probes);
    return checks;
  }
  const root = path.dirname(configPath);
  const rel = (p: string) => path.relative(process.cwd(), path.resolve(root, p)) || ".";

  let opts: ResolvedOptions;
  let browser = false;
  try {
    const raw = parseConfigText<SlicetestOptions & { include?: unknown }>(await readFile(configPath, "utf8"), configPath);
    delete raw.include;
    browser = raw.browser !== undefined;
    opts = resolveOptions(raw, root);
    add("ok", `config ${rel(configPath)}`);
  } catch (e) {
    add("fail", `config ${rel(configPath)}`, (e as Error).message.replace(/^slicetest: /, ""));
    return checks;
  }

  // Database: a server that's there already, or a container runtime to start one in.
  // Resolved: SLICETEST_DATABASE_URL only when its scheme is this project's engine, as the run reads it.
  const url = opts.db.url;
  if (opts.db.none) {
    add("ok", "no database (db: false)");
    if (Object.keys(opts.containers).length) await checkContainerRuntime(add, probes, Object.values(opts.containers).map((c) => c.image), true);
  } else if (opts.db.engine === "sqlite") {
    const [maj = 0, min = 0] = process.versions.node.split(".").map(Number);
    if (maj > 22 || (maj === 22 && min >= 5)) add("ok", "sqlite (node:sqlite, no server needed)");
    else add("fail", "sqlite needs Node.js 22.5 or later", `this is ${process.versions.node}; slicetest uses the built-in node:sqlite`);
    if (Object.keys(opts.containers).length) await checkContainerRuntime(add, probes, Object.values(opts.containers).map((c) => c.image), true);
  } else if (url) {
    try {
      await probes.database(opts, url);
      add("ok", `${opts.db.engine} at ${redact(url)}`);
    } catch (e) {
      add("fail", `${opts.db.engine} at ${redact(url)}`, `can't connect: ${(e as Error).message}. It must be a superuser (root) connection that can create databases`);
    }
  } else if (opts.db.engine !== "postgres" || opts.db.server === "container") {
    await checkContainerRuntime(add, probes, [opts.db.image, ...Object.values(opts.containers).map((c) => c.image)]);
  } else {
    await checkPostgresServer(add, probes, opts);
  }
  const packages = opts.db.engine === "mysql" ? ["mysql2", "@testcontainers/mysql"] : opts.db.engine === "mssql" ? ["mssql", "@testcontainers/mssqlserver"] : [];
  for (const pkg of url ? packages.slice(0, 1) : packages) {
    if (probes.resolvePackage(pkg, root)) add("ok", `${pkg} installed`);
    else add("fail", `${pkg} not installed`, `db.engine "${opts.db.engine}" needs it: npm i -D ${pkg}`);
  }
  if (opts.db.engine === "mssql" && !url && !opts.db.acceptEula) {
    add("fail", "SQL Server license not accepted", "the mssql/server image starts only once its license is accepted: read https://go.microsoft.com/fwlink/?linkid=857698 and set db.acceptEula: true, or point db.url at a server you have");
  }

  const m = opts.db.migrate;
  if (opts.db.none) {
    // Nothing to migrate.
  } else if (!m) add("warn", "db.migrate not set", "scenarios run against an empty database unless the app creates its own tables");
  else if ("atlas" in m) {
    await checkPath(add, "migrations", m.atlas.dir.replace(/^file:\/\//, ""), root, rel);
    try {
      add("ok", `atlas CLI (${await probes.command("atlas", ["version"])})`);
    } catch {
      add("fail", "atlas CLI not found", "db.migrate.atlas runs `atlas migrate apply`. Install it: https://atlasgo.io/getting-started");
    }
  } else if ("sql" in m) await checkPath(add, "migrations", m.sql, root, rel);
  else for (const input of m.inputs ?? []) await checkPath(add, "migration input", input, root, rel);
  for (const file of seedFiles(opts.db.seed)) {
    if (!/\.(ya?ml|json)$/i.test(file)) {
      await checkPath(add, "seed", file, root, rel);
      continue;
    }
    // A data seed is read here, so a broken one is reported before any container starts.
    let text: string;
    try {
      text = await readFile(path.resolve(root, file), "utf8");
    } catch {
      await checkPath(add, "seed", file, root, rel);
      continue;
    }
    try {
      const tables = seedRows(file, text);
      add("ok", `seed ${rel(file)} (${tables.map(([t, rows]) => `${t} ×${rows.length}`).join(", ") || "no tables"})`);
    } catch (e) {
      const why = (e as Error).message.replace(/^slicetest: seed [^:]+: /, "");
      add("fail", /must be a list|must map/.test(why) ? `seed ${rel(file)} isn't rows per table` : `seed ${rel(file)} isn't valid ${path.extname(file).slice(1).toUpperCase()}`, why);
    }
  }

  if (m && "command" in m && /\bprisma\b/.test(m.command)) await checkPrisma(add, opts, root, env);

  for (const [label, p] of [["app", opts.app], ...Object.entries(opts.services).map(([n, s]) => [`service ${n}`, s] as const)] as const) {
    if (p.cwd) await checkPath(add, `${label} cwd`, p.cwd, root, rel);
    const seen = new Set<string>();
    for (const command of [p.build, p.command]) {
      const program = command && firstWord(command);
      if (!program || /\{\{|\$/.test(program) || seen.has(program)) continue;
      seen.add(program);
      if (/[\\/]/.test(program)) {
        const cwd = path.resolve(root, p.cwd ?? ".");
        if (existsSync(path.resolve(cwd, program))) add("ok", `${label}: ${program} found`);
        else add("warn", `${label}: ${program} not found`, `\`${command}\` runs it relative to ${rel(cwd)}, where it doesn't exist`);
        continue;
      }
      if (await onPath(program, env)) add("ok", `${label}: ${program} found`);
      else add("warn", `${label}: ${program} not found on PATH`, `\`${command}\` may fail to start. Fine if a shell alias or a relative script provides it`);
    }
  }

  const specs = [...(opts.openapi.app ? [["app OpenAPI", opts.openapi.app]] : []), ...Object.entries(opts.openapi.stubs).map(([n, f]) => [`stub ${n} OpenAPI`, f])];
  for (const [label, file] of specs) {
    try {
      const spec = await OpenApiSpec.load(path.resolve(root, file!), file!);
      add("ok", `${label} ${rel(file!)}`, `${spec.operations().length} operation(s)`);
    } catch (e) {
      add("fail", `${label} ${rel(file!)}`, (e as Error).message.replace(/^slicetest: /, ""));
    }
  }

  for (const [name, r] of Object.entries(opts.recordings)) {
    if (existsSync(r.file)) add("ok", `stub ${name}: recordings ${rel(r.file)}`);
    else add("warn", `stub ${name}: no recordings yet (${rel(r.file)})`, `run once with SLICETEST_RECORD=${name} to record ${r.upstream}`);
  }
  if (browser) checkBrowser(add, probes, opts, root);
  await checkNetwork(add, probes, opts, env, rel);
  return checks;
}

async function checkVitest(add: (s: Check["status"], l: string, d?: string) => void, probes: Probes) {
  try {
    const version = await probes.vitest();
    const { status, hint } = vitestSupport(version);
    // Only a problem is worth a line: a version that works is what npm installs.
    if (status !== "ok") add(status, `Vitest ${version}`, hint);
  } catch (e) {
    add("fail", "Vitest", (e as Error).message);
  }
}

/** With `browser` in the config, the page of `slicetest/browser` needs Playwright and its browser. */
function checkBrowser(add: (s: Check["status"], l: string, d?: string) => void, probes: Probes, opts: ResolvedOptions, root: string) {
  const { name } = opts.browser;
  if (!probes.resolvePackage("playwright", root)) {
    add("fail", "playwright not installed", "browser is set, and page needs it: npm i -D playwright, then npx playwright install " + name);
    return;
  }
  try {
    const { executable, installed } = probes.browser(name, root);
    if (installed) add("ok", `browser ${name}`, executable);
    else add("fail", `browser ${name} not installed`, `Playwright looks for it at ${executable}: npx playwright install ${name}`);
  } catch (e) {
    add("fail", `browser ${name}: couldn't ask Playwright where it is`, (e as Error).message);
  }
}

/** A Prisma schema reads its datasource from variables; `prisma migrate` gets DATABASE_URL and `db.migrate.env`, not `app.env`. */
async function checkPrisma(add: (s: Check["status"], l: string, d?: string) => void, opts: ResolvedOptions, root: string, env: NodeJS.ProcessEnv) {
  const m = opts.db.migrate;
  if (!m || !("command" in m)) return;
  const schemaFile = [path.resolve(root, "prisma/schema.prisma"), path.resolve(root, opts.app.cwd ?? ".", "prisma/schema.prisma")].find((f) => existsSync(f));
  if (!schemaFile) return;
  const seen = new Set<string>();
  for (const { field, name } of prismaDatasourceEnv(await readFile(schemaFile, "utf8"))) {
    if (seen.has(name)) continue;
    seen.add(name);
    const set = `\`${name}: "{{db.url}}"\``;
    if (name !== "DATABASE_URL" && !(name in (m.env ?? {})) && !(name in env)) {
      add("fail", `prisma migrate doesn't get ${name}`, `prisma/schema.prisma reads it (${field}) and \`${m.command}\` fails with P1012 without it. Add ${set} to db.migrate.env: app.env is not passed to the migration`);
    }
    if (!(name in (opts.app.env ?? {})) && !(name in env)) add("warn", `the app doesn't get ${name}`, `prisma/schema.prisma reads it. Add ${set} to app.env`);
  }
}

/**
 * The upstream proxy and the CAs, for a project whose runs connect anywhere for the app
 * (`hosts`, `offline`, Neon) or may record a stub's upstream, or that sets `network`.
 */
async function checkNetwork(add: (s: Check["status"], l: string, d?: string) => void, probes: Probes, opts: ResolvedOptions, env: NodeJS.ProcessEnv, rel: (p: string) => string) {
  // Recordings count whether or not SLICETEST_RECORD is set now: recording is when the proxy matters.
  if (!needsNetwork({ ...opts, recordings: {} }) && !Object.keys(opts.recordings).length && !Object.keys(opts.network).length) return;
  let roots: string[] = [...tls.rootCertificates];
  try {
    const trust = await trustedCertificates({ env, ca: (opts.network.ca ?? []).map((file) => ({ file: path.resolve(opts.root, file), label: "network.ca" })), system: () => probes.systemCertificates() });
    roots = [...roots, ...trust.extra];
    const found = trust.sources.filter((s) => s.count > 0).map((s) => `${s.label}${s.file ? ` ${s.label === "network.ca" ? rel(s.file) : s.file}` : ""} (${s.count})`);
    add("ok", `${trust.extra.length} CA certificate(s) trusted besides the public roots`, found.length ? `from ${found.join(", ")}; the app gets them in its trust settings` : undefined);
    for (const w of trust.warnings) add("warn", "a CA file in the environment was left out", w);
  } catch (e) {
    add("fail", "network.ca", (e as Error).message.replace(/^slicetest: network\.ca: /, ""));
  }
  let upstream: Upstream;
  try {
    upstream = Upstream.from(env, opts.network);
  } catch (e) {
    add("fail", "upstream proxy", (e as Error).message.replace(/^slicetest: /, ""));
    return;
  }
  const servers = [...new Set([upstream.https, upstream.http].filter((s): s is ProxyServer => !!s))];
  if (!servers.length) {
    add("ok", "no upstream proxy", opts.network.proxy === false ? "network.proxy is false: hosts no stub answers are reached directly" : "HTTPS_PROXY / HTTP_PROXY aren't set: hosts no stub answers are reached directly");
    return;
  }
  const noProxy = upstream.noProxy.entries.filter((e) => e.trim());
  for (const server of servers) {
    // A recording stub's upstream is a host the run will tunnel to: trying it checks the credentials as well.
    const target = Object.values(opts.recordings)
      .map((r) => new URL(r.upstream))
      .map((u) => ({ host: u.hostname, port: Number(u.port || (u.protocol === "https:" ? 443 : 80)), scheme: u.protocol === "https:" ? ("https" as const) : ("http" as const) }))
      .find((t) => upstream.for(t.host, t.port, t.scheme) === server);
    const label = `upstream proxy ${server.display} (${server.source})`;
    try {
      await probes.proxy(server, target, roots);
      add("ok", label, `${target ? `CONNECT ${target.host}:${target.port} went through` : "answers"}; ${noProxy.length ? `reached directly: ${noProxy.join(", ")}` : "no NO_PROXY hosts"}`);
    } catch (e) {
      add("fail", label, (e as Error).message.replace(/^slicetest: /, ""));
    }
  }
}

/** `containersOnly`: the database doesn't need it, only `containers` do, so a database URL is no way out. */
async function checkContainerRuntime(add: (s: Check["status"], l: string, d?: string) => void, probes: Probes, images: string[] = [], containersOnly = false) {
  const forWhat = images.length ? `runs ${images.join(", ")}` : undefined;
  try {
    add("ok", `container runtime: ${await probes.containerRuntime()}`, forWhat);
    await checkImages(add, probes, images);
  } catch (e) {
    const why = (e as Error).message.split("\n")[0];
    add(
      "fail",
      "no container runtime",
      containersOnly
        ? `${why}. \`containers\` need one (${forWhat}): start Docker or a Podman machine (\`podman machine start\`)`
        : `${why}. Start Docker or a Podman machine (\`podman machine start\`), or set SLICETEST_DATABASE_URL / db.url to an existing database server`,
    );
  }
}

/** `db.server` auto or local: a container where a runtime answers (auto), else the installed PostgreSQL. */
async function checkPostgresServer(add: (s: Check["status"], l: string, d?: string) => void, probes: Probes, opts: ResolvedOptions) {
  const containers = Object.values(opts.containers).map((c) => c.image);
  let noRuntime: string | undefined;
  if (opts.db.server === "auto") {
    let runtime: string | undefined;
    try {
      runtime = await probes.containerRuntime();
    } catch (e) {
      noRuntime = (e as Error).message.split("\n")[0]!;
    }
    if (runtime) {
      add("ok", `container runtime: ${runtime}`, `runs ${[opts.db.image, ...containers].join(", ")}`);
      await checkImages(add, probes, [opts.db.image, ...containers]);
      return;
    }
  }
  const wanted = imageMajor(opts.db.image);
  let found: Awaited<ReturnType<Probes["localPostgres"]>>;
  try {
    found = await probes.localPostgres(wanted);
  } catch (e) {
    add("fail", "can't start PostgreSQL", (e as Error).message.replace(/^slicetest: /, ""));
    return;
  }
  const { install } = found;
  if (!install) {
    if (noRuntime) add("fail", "no database server", noServer(noRuntime, found.looked));
    else add("fail", "no PostgreSQL installed", `db.server is "local" (${lookedText(found.looked)}). Install PostgreSQL or put its bin directory on PATH`);
  } else {
    const detail = [
      ...(noRuntime ? [`${noRuntime}. Set db.server: local to always use it`] : []),
      ...(install.user ? [`runs as user ${install.user}: PostgreSQL refuses to run as root`] : []),
    ];
    add("ok", `postgres ${install.version} from ${install.bin}${noRuntime ? " (no container runtime)" : ""}`, detail.join("; ") || undefined);
    if (wanted !== undefined && wanted !== install.major) {
      add("warn", `db.image is ${opts.db.image}, the local PostgreSQL is ${install.major}`, `what changed between the two versions may behave differently than in production: install PostgreSQL ${wanted} to match`);
    }
    const repo = opts.db.image.replace(/[:@].*$/, "").split("/").pop();
    if (repo !== "postgres") {
      add("warn", `db.image is ${opts.db.image}, not the postgres image`, "the installed PostgreSQL may lack the extensions that image adds (pgvector, PostGIS, …): migrations that create them fail. Install them, or use a container");
    }
  }
  if (containers.length) await checkContainerRuntime(add, probes, containers, true);
}

/** Each image is there or can be pulled: behind a company network, pulls are what fails first. */
async function checkImages(add: (s: Check["status"], l: string, d?: string) => void, probes: Probes, images: string[]) {
  for (const image of [...new Set(images)]) {
    try {
      const got = await probes.image(image);
      add("ok", `image ${got.name}${got.name !== image ? ` (${image}, through TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX)` : ""}`, got.pulled ? "pulled" : "already there");
    } catch (e) {
      add(
        "fail",
        `can't pull image ${image}`,
        `${(e as Error).message.split("\n")[0]}. The container runtime pulls with its own proxy settings, not slicetest's: set the proxy for Docker's daemon or Docker Desktop, or for Podman. ` +
          "For a company registry mirror, set TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX (e.g. registry.example.com/dockerhub/), or name the mirror's image in db.image / containers.<name>.image (docs/corporate-network.md)",
      );
    }
  }
}

async function checkPath(add: (s: Check["status"], l: string, d?: string) => void, label: string, p: string, root: string, rel: (p: string) => string) {
  try {
    await stat(path.resolve(root, p));
    add("ok", `${label} ${rel(p)}`);
  } catch {
    add("fail", `${label} ${rel(p)} not found`, `paths in the config are relative to the config file's directory (${rel(".")})`);
  }
}

function firstWord(command: string) {
  return /^\s*(?:"([^"]+)"|(\S+))/.exec(command)?.slice(1).find(Boolean);
}

async function onPath(program: string, env: NodeJS.ProcessEnv) {
  const exts = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      if (existsSync(path.join(dir, program + ext)) || existsSync(path.join(dir, program))) return true;
    }
  }
  return false;
}

function redact(url: string) {
  return url.replace(/\/\/([^:/@]+):[^@]*@/, "//$1:***@");
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string) {
  return Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(message)), ms).unref())]);
}

export function formatChecks(checks: Check[]) {
  const icon = { ok: "✓", warn: "!", fail: "✗" };
  const lines = checks.map((c) => `  ${icon[c.status]} ${c.label}${c.detail ? `\n      ${c.detail}` : ""}`);
  const fails = checks.filter((c) => c.status === "fail").length;
  const warns = checks.filter((c) => c.status === "warn").length;
  const summary = fails ? `${fails} problem(s) to fix before running.` : warns ? `Ready to run, with ${warns} warning(s).` : "Ready to run.";
  return `${lines.join("\n")}\n\n${summary}\n`;
}
