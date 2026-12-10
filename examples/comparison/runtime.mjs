import { spawnSync } from "node:child_process";

const run = (cmd, args) => spawnSync(cmd, args, { encoding: "utf8" });
const text = (cmd, args) => (run(cmd, args).stdout ?? "").trim();

export function containerRuntime() {
  // Not `podman machine inspect` alone: it prints the socket of a stopped machine too.
  if (run("podman", ["info"]).status === 0) {
    const socket = text("podman", ["machine", "inspect", "--format", "{{.ConnectionInfo.PodmanSocket.Path}}"]);
    return {
      cli: "podman",
      socket,
      env: { ...(socket ? { DOCKER_HOST: `unix://${socket}` } : {}), TESTCONTAINERS_RYUK_DISABLED: "true" },
      describe: () => ({
        containerRuntime: `${text("podman", ["--version"])}; machine: ${text("podman", ["info", "--format", "{{.Version.Version}}"])}`,
        containerResources: text("podman", ["machine", "inspect", "--format", "{{.Resources.CPUs}} CPUs, {{.Resources.Memory}} MiB"]),
      }),
    };
  }
  if (run("docker", ["info"]).status === 0) {
    return {
      cli: "docker",
      socket: "",
      env: {},
      describe: () => ({
        containerRuntime: `Docker ${text("docker", ["version", "--format", "{{.Server.Version}}"])} (${text("docker", ["info", "--format", "{{.OperatingSystem}}"])})`,
        containerResources: `${text("docker", ["info", "--format", "{{.NCPU}}"])} CPUs, ${Math.round(Number(text("docker", ["info", "--format", "{{.MemTotal}}"])) / 2 ** 20)} MiB`,
      }),
    };
  }
  throw new Error("No container runtime answers: start a Podman machine (`podman machine start`) or Docker.");
}
