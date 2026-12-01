import { spawnSync } from "node:child_process";

export function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** For a failure message: what the left processes are, whose children, and which reapers are still there. */
export function describeLeft(pids: number[]) {
  if (process.platform !== "win32") {
    return spawnSync("ps", ["-o", "pid,ppid,pgid,args", "-p", pids.join(",")], { encoding: "utf8" }).stdout;
  }
  const filter = [...pids.map((p) => `ProcessId=${p}`), "Name='node.exe'"].join(" OR ");
  const script = `Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { '{0} parent {1} (parent alive: {2}) {3}' -f $_.ProcessId, $_.ParentProcessId, [bool](Get-Process -Id $_.ParentProcessId -ErrorAction SilentlyContinue), $_.CommandLine }`;
  return spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true }).stdout;
}
