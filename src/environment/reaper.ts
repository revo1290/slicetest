import { spawn, type ChildProcess } from "node:child_process";

/**
 * An app's shell (its pid, and when it was spawned), a container (its id, and the Docker host it runs on), or a
 * local PostgreSQL cluster (its directory, stopped with `pg_ctl` as the user it runs as, then removed).
 */
export type Leftover =
  | { kind: "app"; id: string; startedAt: number }
  | { kind: "container"; id: string; dockerHost?: string }
  | { kind: "postgres"; id: string; pgCtl: string; uid?: number; gid?: number };

/**
 * Ends the apps, containers and database servers this process leaves behind when it goes without running any handler:
 * Windows ends a Vitest worker with TerminateProcess, elsewhere SIGKILL does the same. A process of its own sees its stdin close then.
 */
export const reaper = (() => {
  let child: ChildProcess | undefined;
  const send = (message: object) => {
    if (!child) {
      child = spawn(process.execPath, ["-e", REAPER], {
        stdio: ["pipe", "ignore", "ignore"],
        // Without NODE_OPTIONS: an --inspect or --require there is meant for the tests, not for this script.
        env: { ...process.env, NODE_OPTIONS: "" },
        // Not attached: Windows ends a process's attached children with it (libuv's job object), and a terminal's Ctrl+C reaches them.
        detached: true,
        windowsHide: true,
      });
      child.on("error", () => {});
      child.stdin!.on("error", () => {});
      child.unref();
      (child.stdin as unknown as { unref(): void }).unref();
    }
    child.stdin!.write(JSON.stringify(message) + "\n");
  };
  return {
    add: (leftover: Leftover) => send({ add: true, ...leftover }),
    delete: (kind: Leftover["kind"], id: string) => send({ add: false, kind, id }),
  };
})();

// Windows: the job object ends the shell with the worker, and what the shell started is left with no parent, so no
// tree leads to it. Those are found by their parent's pid, created between the shell's start and the worker's end:
// a process created outside that window has that parent pid only because Windows reused it.
const REAPER = `const { spawnSync } = require("node:child_process");
const { rmSync } = require("node:fs");
const path = require("node:path");
const shells = new Map();
const containers = new Map();
const clusters = new Map();
let rest = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  const lines = (rest + chunk).split("\\n");
  rest = lines.pop();
  for (const line of lines) {
    const m = JSON.parse(line);
    const held = m.kind === "app" ? shells : m.kind === "postgres" ? clusters : containers;
    if (m.add) held.set(m.id, m);
    else held.delete(m.id);
  }
});
function orphans(ended) {
  const filter = [...shells.keys()].map((p) => "ProcessId=" + p + " OR ParentProcessId=" + p).join(" OR ");
  const script = "Get-CimInstance Win32_Process -Filter '" + filter + "' | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }";
  const out = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true }).stdout || "";
  const found = [];
  for (const line of out.split(/\\r?\\n/)) {
    const [pid, parent, created] = line.trim().split(" ");
    const shell = shells.get(pid) || shells.get(parent);
    if (shell && Number(created) >= shell.startedAt - 1000 && Number(created) <= ended) found.push(pid);
  }
  return found;
}
function end() {
  const ended = Date.now();
  if (process.platform === "win32") {
    if (shells.size) for (const pid of orphans(ended)) spawnSync("taskkill", ["/pid", pid, "/T", "/F"], { stdio: "ignore", windowsHide: true });
  } else {
    for (const pid of shells.keys()) try { process.kill(-Number(pid), "SIGKILL"); } catch {}
  }
  for (const c of containers.values()) {
    const env = c.dockerHost ? { ...process.env, DOCKER_HOST: c.dockerHost } : process.env;
    for (const cli of ["docker", "podman"]) {
      if (spawnSync(cli, ["rm", "-f", c.id], { stdio: "ignore", timeout: 10000, windowsHide: true, env }).status === 0) break;
    }
  }
  for (const c of clusters.values()) {
    const as = c.uid === undefined ? {} : { uid: c.uid, gid: c.gid };
    spawnSync(c.pgCtl, ["stop", "-D", path.join(c.id, "data"), "-m", "immediate", "-w", "-t", "30"], { cwd: c.id, stdio: "ignore", timeout: 40000, windowsHide: true, ...as });
    try { rmSync(c.id, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  }
  process.exit();
}
for (const e of ["end", "close", "error"]) process.stdin.on(e, end);
`;
