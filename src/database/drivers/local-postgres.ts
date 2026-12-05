import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chownSync, closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { reaper } from "../../environment/reaper.js";

/**
 * A PostgreSQL server started from binaries installed on the machine, for when no container runtime is there
 * (cloud agent sandboxes, Windows, a laptop without Docker). Throwaway clusters: no fsync, trust auth.
 */
export interface PostgresInstall {
  /** Directory holding `postgres`, `initdb` and `pg_ctl`. */
  bin: string;
  version: string;
  major: number;
}

const WINDOWS = process.platform === "win32";
const exe = (bin: string, name: string) => path.join(bin, WINDOWS ? `${name}.exe` : name);
const exec = promisify(execFile);

/** The major version a Postgres image tag names: `postgres:17-alpine` → 17, `pgvector/pgvector:pg16` → 16. */
export function imageMajor(image: string) {
  const slash = image.lastIndexOf("/");
  const colon = image.indexOf(":", slash + 1);
  if (colon < 0) return undefined;
  const m = /^(?:pg)?(\d+)/.exec(image.slice(colon + 1));
  return m ? Number(m[1]) : undefined;
}

/**
 * Where to look, in order: PATH, `pg_config --bindir`, then where Debian/Ubuntu, the PGDG RPMs,
 * Homebrew, Postgres.app and the EDB Windows installer put each version.
 */
export function postgresDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, list: (dir: string) => string[] | undefined, pgConfigBin?: string) {
  const join = platform === "win32" ? path.win32.join : path.posix.join;
  const dirs = (env.PATH ?? env.Path ?? "").split(platform === "win32" ? ";" : ":").filter(Boolean);
  if (pgConfigBin) dirs.push(pgConfigBin);
  const versions = (parent: string, match: RegExp, sub: string) =>
    (list(parent) ?? [])
      .filter((n) => match.test(n))
      .sort((a, b) => parseFloat(a.replace(/^\D+/, "")) - parseFloat(b.replace(/^\D+/, "")))
      .map((n) => join(parent, n, sub));
  if (platform === "linux") dirs.push(...versions("/usr/lib/postgresql", /^\d+$/, "bin"), ...versions("/usr", /^pgsql-\d+$/, "bin"));
  if (platform === "darwin") {
    for (const brew of ["/opt/homebrew/opt", "/usr/local/opt"]) dirs.push(...versions(brew, /^postgresql@\d+$/, "bin"));
    dirs.push(...versions("/Applications/Postgres.app/Contents/Versions", /^\d+$/, "bin"));
  }
  if (platform === "win32") {
    for (const pf of new Set([env.ProgramFiles, env["ProgramW6432"]].filter(Boolean))) dirs.push(...versions(join(pf!, "PostgreSQL"), /^\d+$/, "bin"));
  }
  return dirs.filter((d, i) => dirs.indexOf(d) === i);
}

/** What `postgresDirs` covers, for messages. */
export function lookedIn(platform = process.platform) {
  const places = ["PATH"];
  if (platform === "linux") places.push("/usr/lib/postgresql/*/bin", "/usr/pgsql-*/bin");
  if (platform === "darwin") places.push("Homebrew postgresql@*", "Postgres.app");
  if (platform === "win32") places.push("Program Files\\PostgreSQL\\*\\bin");
  return places;
}

interface FindDeps {
  dirs(): string[];
  hasBinaries(dir: string): boolean;
  version(dir: string): Promise<string>;
}

const machineDeps: FindDeps = {
  dirs() {
    let pgConfig: string | undefined;
    try {
      pgConfig = execFileSync("pg_config", ["--bindir"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 5000 }).trim() || undefined;
    } catch {
      // No pg_config on PATH.
    }
    const list = (dir: string) => {
      try {
        return readdirSync(dir);
      } catch {
        return undefined;
      }
    };
    return postgresDirs(process.env, process.platform, list, pgConfig);
  },
  hasBinaries: (dir) => ["postgres", "initdb", "pg_ctl"].every((n) => existsSync(exe(dir, n))),
  async version(dir) {
    const { stdout } = await exec(exe(dir, "postgres"), ["--version"], { windowsHide: true, timeout: 10_000 });
    return stdout;
  },
};

/** The installed PostgreSQL to use: the image's major version if one is there, else the newest. */
export async function findPostgres(preferMajor?: number, deps: FindDeps = machineDeps): Promise<PostgresInstall | undefined> {
  const found: PostgresInstall[] = [];
  const seen = new Set<string>();
  for (const dir of deps.dirs()) {
    if (seen.has(dir) || !deps.hasBinaries(dir)) continue;
    seen.add(dir);
    const m = /\(PostgreSQL\)\s+(\d+)(?:\.(\d+))?/.exec(await deps.version(dir).catch(() => ""));
    if (!m) continue;
    found.push({ bin: dir, version: m[2] === undefined ? m[1]! : `${m[1]}.${m[2]}`, major: Number(m[1]) });
  }
  return found.find((f) => f.major === preferMajor) ?? found.reduce<PostgresInstall | undefined>((best, f) => (!best || f.major > best.major ? f : best), undefined);
}

export interface ServerUser {
  name: string;
  uid: number;
  gid: number;
}

/**
 * PostgreSQL refuses to run as root, which is how agent sandboxes and many containers run. Then the server runs
 * as an existing unprivileged user. Not by creating one: that would change the host for good.
 */
export function serverUser(uid = process.getuid?.(), lookup: (name: string) => { uid: number; gid: number } | undefined = lookupUser): ServerUser | undefined {
  if (uid !== 0) return undefined;
  for (const name of ["postgres", "nobody"]) {
    const ids = lookup(name);
    if (ids) return { name, ...ids };
  }
  throw new Error('slicetest: PostgreSQL refuses to run as root, and there is neither a "postgres" nor a "nobody" user to run it as. Run slicetest as another user, or set SLICETEST_DATABASE_URL / db.url to a server you start yourself');
}

function lookupUser(name: string) {
  try {
    const id = (flag: string) => Number(execFileSync("id", [flag, name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
    return { uid: id("-u"), gid: id("-g") };
  } catch {
    return undefined;
  }
}

export interface LocalServer {
  url: string;
  /** Holds the cluster (`data/`) and its log. */
  dir: string;
  user?: ServerUser;
  stop(): Promise<unknown>;
}

/**
 * Starts a server from `install`. With `reuse`, the cluster lives in a fixed directory of the temp dir and is left
 * running, like a reused container, so later runs find it with its cached templates; otherwise it is removed on stop.
 */
export async function startLocalPostgres(install: PostgresInstall, reuse: boolean): Promise<LocalServer> {
  const user = serverUser();
  const owned = (dir: string) => {
    if (user) chownSync(dir, user.uid, user.gid);
  };
  if (reuse) {
    const dir = path.join(os.tmpdir(), `slicetest-pg${install.major}-${createHash("sha256").update(`${install.bin}\0${process.getuid?.() ?? os.userInfo().username}`).digest("hex").slice(0, 10)}`);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    checkOwnDir(dir);
    owned(dir);
    const running = await runningServer(dir);
    if (running) return { url: running, dir, user, stop: async () => {} };
    if (!existsSync(path.join(dir, "data", "PG_VERSION"))) await initCluster(install, dir, user);
    try {
      return { url: await startCluster(install, dir, user), dir, user, stop: async () => {} };
    } catch (e) {
      // Another run started it at the same moment.
      const url = await runningServer(dir);
      if (url) return { url, dir, user, stop: async () => {} };
      throw e;
    }
  }

  const dir = await mkdtemp(path.join(os.tmpdir(), "slicetest-pg-"));
  owned(dir);
  const leftover = { kind: "postgres" as const, id: dir, pgCtl: exe(install.bin, "pg_ctl"), ...(user ? { uid: user.uid, gid: user.gid } : {}) };
  reaper.add(leftover);
  try {
    await initCluster(install, dir, user);
    const url = await startCluster(install, dir, user);
    return {
      url,
      dir,
      user,
      async stop() {
        await pgCtl(install, dir, user, ["stop", "-D", path.join(dir, "data"), "-m", "fast", "-w", "-t", "60"]).catch(() => {});
        await rm(dir, { recursive: true, force: true, maxRetries: 5 });
        reaper.delete("postgres", dir);
      },
    };
  } catch (e) {
    await pgCtl(install, dir, user, ["stop", "-D", path.join(dir, "data"), "-m", "immediate", "-w"]).catch(() => {});
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    reaper.delete("postgres", dir);
    throw e;
  }
}

/** A fixed path in a shared temp dir could have been made by another user to catch our cluster. */
function checkOwnDir(dir: string) {
  const info = lstatSync(dir);
  const uid = process.getuid?.();
  if (!info.isDirectory() || (uid !== undefined && info.uid !== uid && !(uid === 0 && info.uid === serverUser()?.uid))) {
    throw new Error(`slicetest: ${dir} isn't a directory of this user; remove it, or set db.reuse: false`);
  }
}

async function initCluster(install: PostgresInstall, dir: string, user?: ServerUser) {
  // Into a fresh directory, renamed when done: a run killed halfway leaves no half-made cluster to start.
  const tmp = path.join(dir, `init-${process.pid}-${Date.now().toString(36)}`);
  try {
    const args = ["-D", tmp, "-U", "postgres", "-A", "trust", "-E", "UTF8", "--no-locale", "--no-sync"];
    const { code, output } = await run(exe(install.bin, "initdb"), args, dir, user);
    if (code !== 0) throw new Error(`slicetest: initdb from ${install.bin} failed:\n${tail(output)}`);
    await rename(tmp, path.join(dir, "data")).catch(async (e: NodeJS.ErrnoException) => {
      // Another run made it first.
      if (!existsSync(path.join(dir, "data", "PG_VERSION"))) throw e;
    });
  } finally {
    await rm(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function startCluster(install: PostgresInstall, dir: string, user?: ServerUser) {
  const data = path.join(dir, "data");
  const log = path.join(dir, "postgres.log");
  for (let attempt = 1; ; attempt++) {
    const port = await freePort();
    // Throwaway data: the same call as SQLite's `synchronous = OFF`. No Unix socket: its path can be too long on macOS.
    const settings = [`-p ${port}`, "-c listen_addresses=127.0.0.1", "-c fsync=off", "-c synchronous_commit=off", "-c full_page_writes=off", ...(WINDOWS ? [] : ["-c unix_socket_directories=''"])];
    const { code, output } = await pgCtl(install, dir, user, ["start", "-D", data, "-w", "-t", "60", "-l", log, "-o", settings.join(" ")]);
    if (code === 0) return `postgresql://postgres@127.0.0.1:${port}/postgres`;
    const serverLog = await readFile(log, "utf8").catch(() => "");
    if (attempt < 3 && /could not bind|address already in use/i.test(serverLog.slice(-2000))) continue;
    throw new Error(`slicetest: PostgreSQL from ${install.bin} didn't start (pg_ctl start, exit ${code}):\n${tail(output)}${serverLog ? `\nServer log (${log}):\n${tail(serverLog)}` : ""}`);
  }
}

/** The URL of the server already running on this cluster, if one is. */
async function runningServer(dir: string) {
  let lines: string[];
  try {
    lines = readFileSync(path.join(dir, "data", "postmaster.pid"), "utf8").split(/\r?\n/);
  } catch {
    return undefined;
  }
  const url = `postgresql://postgres@127.0.0.1:${Number(lines[3])}/postgres`;
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  client.on("error", () => {});
  try {
    await client.connect();
    const { rows } = await client.query<{ dir: string }>("SELECT current_setting('data_directory') AS dir");
    // The port may since belong to another server.
    return samePath(rows[0]!.dir, path.join(dir, "data")) ? url : undefined;
  } catch {
    return undefined;
  } finally {
    await client.end().catch(() => {});
  }
}

function samePath(a: string, b: string) {
  const norm = (p: string) => {
    let r = path.resolve(p);
    try {
      r = realpathSync(r);
    } catch {
      // Compare as given.
    }
    return WINDOWS ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

function pgCtl(install: PostgresInstall, dir: string, user: ServerUser | undefined, args: string[]) {
  return run(exe(install.bin, "pg_ctl"), args, dir, user);
}

/**
 * Output goes to a file, not a pipe: on Windows pg_ctl starts the server through cmd.exe, which inherits the pipe
 * and keeps it open while the server runs, so waiting for the pipe to close would wait for the server to stop.
 */
async function run(cmd: string, args: string[], dir: string, user?: ServerUser) {
  const outFile = path.join(dir, `.out-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const fd = openSync(outFile, "w");
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(cmd, args, {
        cwd: dir,
        stdio: ["ignore", fd, fd],
        windowsHide: true,
        // Its own session, so a terminal's Ctrl+C doesn't reach the server before the run has dropped its databases.
        detached: !WINDOWS,
        ...(user ? { uid: user.uid, gid: user.gid } : {}),
        env: { ...process.env, LC_ALL: "C", PGDATA: undefined, PGPORT: undefined, PGHOST: undefined },
      });
      child.on("error", reject);
      child.on("exit", resolve);
    });
    return { code, output: await readFile(outFile, "utf8").catch(() => "") };
  } finally {
    closeSync(fd);
    await rm(outFile, { force: true });
  }
}

function tail(text: string) {
  return text.trim().split(/\r?\n/).slice(-20).join("\n");
}

function freePort() {
  return new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}
