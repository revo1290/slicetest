import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export async function showReport(dir: string) {
  const file = path.resolve(dir, "index.html");
  const exists = await stat(file).then((info) => info.isFile(), () => false);
  if (!exists) throw new Error(`slicetest show-report: no report at ${file}. Run slicetest --trace on first.`);

  const command = process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  await new Promise<void>((resolve, reject) => {
    // A detached opener can outlive the caller and hold its working directory open on Windows.
    const browser = spawn(command, [file], { cwd: homedir(), stdio: "ignore", detached: true, windowsHide: true });
    browser.once("error", (error) => reject(new Error(`slicetest show-report: open ${file} in a browser (${error.message})`, { cause: error })));
    browser.once("spawn", () => {
      browser.unref();
      resolve();
    });
  });
  process.stdout.write(`${file}\n`);
}
