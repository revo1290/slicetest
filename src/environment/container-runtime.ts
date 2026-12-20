import { execFileSync } from "node:child_process";
import { sleep } from "../util/sleep.js";

/**
 * Testcontainers talks to the Docker API. When Docker isn't configured but a
 * Podman machine is running, point Testcontainers at Podman's socket (macOS,
 * Linux) or named pipe (Windows).
 */
export function configureContainerRuntime(platform = process.platform) {
  if (process.env.DOCKER_HOST) return;
  const windows = platform === "win32";
  try {
    const field = windows ? "PodmanPipe" : "PodmanSocket";
    const location = execFileSync("podman", ["machine", "inspect", "--format", `{{.ConnectionInfo.${field}.Path}}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
    if (!location || location === "<no value>") return;
    process.env.DOCKER_HOST = dockerHost(location, windows);
    // Ryuk needs a privileged socket mount that rootless Podman usually refuses.
    process.env.TESTCONTAINERS_RYUK_DISABLED ??= "true";
  } catch {
    // No podman; let Testcontainers find Docker on its own.
  }
}

/** `\\.\pipe\podman-machine-default` → `npipe:////./pipe/podman-machine-default`. */
export function dockerHost(location: string, windows: boolean) {
  return windows ? `npipe://${location.replace(/\\/g, "/")}` : `unix://${location}`;
}

/** Testcontainers declares Node.js 22.22+; below that its HTTP library fails when it loads. */
export function nodeTooOldForContainers(version = process.versions.node) {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major < 22 || (major === 22 && minor < 22);
}

/** Loads a Testcontainers module; on an old Node.js, says that is the reason instead of showing the library's TypeError. */
export async function loadContainers<T>(load: () => Promise<T>, version = process.versions.node): Promise<T> {
  try {
    return await load();
  } catch (e) {
    if (!nodeTooOldForContainers(version)) throw e;
    throw new Error(
      `slicetest: Node.js ${version} can't load the container library (${(e as Error).message}). Starting a database or a dependency in a container needs Node.js 22.22 or later: upgrade Node.js, or use a database server you run yourself (SLICETEST_DATABASE_URL or db.url; no containers are then started for it).`,
      { cause: e },
    );
  }
}

/** A container that didn't come up, with the lines of its log kept for the message. */
export class ContainerStartError extends Error {
  constructor(
    message: string,
    readonly logs: string[],
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/**
 * Starts a container. One that exits before it is ready (too little memory, a crash, emulation) leaves Testcontainers
 * saying only that its log ended, so the error carries the container's log: its first lines, where a server says
 * why it stopped, and its last, since a crash dump tool writes pages after that.
 */
export async function startWithLogs<T>(definition: { withLogConsumer(consumer: (stream: NodeJS.ReadableStream) => unknown): unknown; start(): Promise<T> }, label: string): Promise<T> {
  const head: string[] = [];
  const tail: string[] = [];
  let dropped = false;
  const keep = (line: string) => {
    if (!line.trim()) return;
    if (head.length < 40) return void head.push(line.trimEnd());
    tail.push(line.trimEnd());
    if (tail.length > 20) (tail.shift(), (dropped = true));
  };
  definition.withLogConsumer((stream) => {
    let rest = "";
    stream.on("data", (chunk: Buffer | string) => {
      const parts = (rest + chunk.toString()).split(/\r?\n/);
      rest = parts.pop() ?? "";
      parts.forEach(keep);
    });
    stream.on("end", () => keep(rest));
    stream.on("error", () => {});
  });
  try {
    return await definition.start();
  } catch (e) {
    // The consumer's stream can lag the wait strategy's by a moment.
    await sleep(200);
    const shown = [...head, ...(dropped ? ["…"] : []), ...tail];
    const log = shown.length ? `\nIts log:\n${shown.map((l) => `  ${l}`).join("\n")}` : "";
    throw new ContainerStartError(`slicetest: ${label} didn't start: ${(e as Error).message}${log}`, [...head, ...tail], { cause: e });
  }
}

/** Starts again with a new container while `crashed` matches the last one's log, which a crash at start-up can be. */
export async function startAgainAfterCrash<T>(start: () => Promise<T>, { attempts, crashed, note }: { attempts: number; crashed: RegExp; note: (text: string) => void }): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await start();
    } catch (e) {
      const logs = (e as { logs?: unknown }).logs;
      if (attempt >= attempts || !Array.isArray(logs) || !logs.some((l) => crashed.test(String(l)))) throw e;
      note(`crashed while starting (attempt ${attempt} of ${attempts}); starting a new one`);
    }
  }
}
