import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { ScenarioContext } from "../runner/runtime.js";
import { requestUrl } from "../protocols/request-url.js";
import { buildScenario, type Exchange } from "../scenario-yaml/recorded-scenario.js";
import { sleep } from "../util/sleep.js";

/**
 * `npx slicetest record`: use the app for real (a browser, curl, a mobile
 * client) through a proxy, and get the session back as a YAML scenario: the
 * requests, the responses to expect, the stubbed services' replies and the
 * database changes. The session runs as one long scenario, so the app, the
 * database and the stubs are the same ones the tests use.
 */

/** Passed from the CLI to the session through the environment. */
export interface RecordSession {
  /** Written by the session: `{ "url": … }` once the proxy listens, `{ "done": … }` at the end. */
  stateFile: string;
  /** Created by the CLI when the user is done. */
  stopFile: string;
  out: string;
  port: number;
  stubs: string[];
}

export const SESSION_ENV = "SLICETEST_RECORD_SESSION";

/** Hop-by-hop headers, and the ones fetch rewrites. */
const DROP_REQUEST = new Set(["host", "connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection", "content-length", "accept-encoding"]);
const DROP_RESPONSE = new Set(["connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length"]);

export async function runSession(ctx: ScenarioContext, session: RecordSession) {
  const exchanges: Exchange[] = [];
  const target = ctx.app.url;
  const proxy = http.createServer(async (req, res) => {
    const requestTarget = req.url ?? "/";
    if (!requestTarget.startsWith("/")) {
      res.writeHead(400, { "content-type": "text/plain" }).end("slicetest record: the request target must be an app path\n");
      return;
    }
    const chunks: Buffer[] = [];
    try {
      for await (const c of req) chunks.push(c as Buffer);
    } catch {
      // The client gave up mid-request (a reload during an upload): nothing to record.
      return;
    }
    const body = Buffer.concat(chunks);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || DROP_REQUEST.has(k)) continue;
      for (const value of Array.isArray(v) ? v : [v]) headers.append(k, value);
    }
    try {
      const upstreamUrl = new URL(target);
      const { pathname, search } = requestUrl(requestTarget, upstreamUrl);
      upstreamUrl.pathname = pathname;
      upstreamUrl.search = search;
      const upstream = await fetch(upstreamUrl, {
        method: req.method,
        headers,
        body: body.length && req.method !== "GET" && req.method !== "HEAD" ? body : undefined,
        redirect: "manual",
      });
      const payload = Buffer.from(await upstream.arrayBuffer());
      const out: Record<string, string | string[]> = {};
      upstream.headers.forEach((v, k) => {
        if (!DROP_RESPONSE.has(k) && k !== "set-cookie") out[k] = v;
      });
      const cookies = upstream.headers.getSetCookie();
      if (cookies.length) out["set-cookie"] = cookies;
      res.writeHead(upstream.status, out).end(payload);
      exchanges.push({
        method: req.method ?? "GET",
        path: requestTarget,
        contentType: req.headers["content-type"],
        body: body.toString("utf8"),
        ...(Buffer.from(body.toString("utf8")).equals(body) ? {} : { lossy: true }),
        status: upstream.status,
        responseType: upstream.headers.get("content-type") ?? undefined,
        response: payload.toString("utf8"),
      });
    } catch (e) {
      res.writeHead(502, { "content-type": "text/plain" }).end(`slicetest record: the app didn't answer: ${(e as Error).message}\n`);
    }
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(session.port, "127.0.0.1", resolve);
  });
  const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  await writeFile(session.stateFile, JSON.stringify({ url, app: target }));

  while (!existsSync(session.stopFile)) await sleep(200);
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
  proxy.closeAllConnections();

  const calls = Object.fromEntries(session.stubs.map((name) => [name, ctx.stub(name).calls()]));
  const changes = await ctx.db.changes();
  const { yaml, summary } = buildScenario(exchanges, calls, changes, { name: path.basename(session.out).replace(/\.scenario\.ya?ml$/, ""), file: session.out });
  await writeFile(session.out, yaml);
  await writeFile(session.stateFile, JSON.stringify({ url, done: true, summary }));
}
