import type { HookOptions } from "../config/config.js";
import type { App } from "../environment/app.js";
import { sleep } from "../util/sleep.js";

const HOOK_TIMEOUT = 5000;

/** Not `new URL(path, base)` alone: `//host/x` and `/\host` would send the request to another host. */
function hookUrl(proc: App, hook: HookOptions) {
  const url = new URL(hook.path, proc.url);
  if (url.origin !== new URL(proc.url).origin) throw new Error(`slicetest: hook path ${JSON.stringify(hook.path)} leaves the ${proc.label} (${url.origin}); use a path on the app`);
  return url;
}

export async function callHook(proc: App, hook: HookOptions, where: string) {
  const method = (hook.method ?? "POST").toUpperCase();
  const what = `${method} ${hook.path}`;
  let res: Response;
  try {
    // Not following redirects: a 3xx must not move the request off the app.
    res = await fetch(hookUrl(proc, hook), { method, redirect: "manual", signal: AbortSignal.timeout(hook.timeout ?? HOOK_TIMEOUT) });
  } catch (e) {
    throw new Error(`slicetest: ${where}: ${what} failed: ${(e as Error).message}. The ${proc.label}'s in-process state wasn't reset, so this scenario could see the previous one's. Check that the ${proc.label} serves ${hook.path}.`);
  }
  const body = (await res.text().catch(() => "")).slice(0, 300);
  if (res.status >= 300) {
    throw new Error(`slicetest: ${where}: ${what} answered ${res.status}${body ? `: ${body}` : ""}. The ${proc.label}'s in-process state wasn't reset, so this scenario could see the previous one's.`);
  }
}

/** One request: is the process idle right now. */
export async function probeIdle(proc: App, hook: HookOptions) {
  try {
    const res = await fetch(hookUrl(proc, hook), { method: (hook.method ?? "GET").toUpperCase(), redirect: "manual", signal: AbortSignal.timeout(1000) });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

/** Poll `app.idle` until it answers 2xx, for `timeout` or until `deadline` (epoch ms), whichever is first. */
export async function pollIdle(proc: App, hook: HookOptions, where: string, deadline?: number) {
  const timeout = hook.timeout ?? HOOK_TIMEOUT;
  const start = Date.now();
  const limit = Math.min(start + timeout, deadline ?? Infinity);
  const method = (hook.method ?? "GET").toUpperCase();
  let answered: string | undefined;
  let unanswered: string | undefined;
  for (;;) {
    try {
      const res = await fetch(hookUrl(proc, hook), { method, redirect: "manual", signal: AbortSignal.timeout(Math.max(100, Math.min(1000, limit - Date.now()))) });
      const body = (await res.text().catch(() => "")).trim().slice(0, 200);
      if (res.ok) return;
      answered = `last answered: ${res.status}${body ? ` ${body}` : ""}`;
      unanswered = undefined;
    } catch (e) {
      unanswered = `got no answer: ${(e as Error).message}`;
    }
    if (Date.now() >= limit) break;
    await sleep(50);
  }
  // Not the last look alone: the limit cuts it short on a busy machine, and "aborted" hid the 503 that says why.
  const last = answered && unanswered ? `${answered}; the latest request ${unanswered}` : (answered ?? unanswered);
  const cut = limit < start + timeout ? `; the test's own timeout left no more (raise it, or lower ${where}.timeout)` : "";
  throw new Error(
    `slicetest: ${where}: the ${proc.label} still had background work after ${Date.now() - start}ms (${method} ${hook.path} ${last})${cut}. ` +
      `Left running, it would write into a later scenario, so the ${proc.label} is restarted before the next one. Finish the work before the scenario ends, wait for it in the scenario, or raise the timeout.`,
  );
}
