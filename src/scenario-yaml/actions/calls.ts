import { expect } from "vitest";
import type { HttpResponse } from "../../protocols/http.js";
import { signWebhook, webhookBody, type WebhookOptions } from "../../protocols/webhook.js";
import { withFiles, multipart } from "../files.js";
import { interpolate } from "../interpolate.js";
import { verifyGrpc, verifyResponse } from "../verify.js";
import { capture, splitCall, type Action, type StepOf } from "./shared.js";

export const requestAction: Action<StepOf<"request">> = {
  label: (step) => (step.concurrency ? `${step.request} ×${step.concurrency}` : step.request),
  every: (step) => step.every ?? 200,
  async run(step, { ctx, vars, base }) {
    const [method, rawPath] = splitCall(step.request);
    const path = interpolate(rawPath, vars) as string;
    const headers = interpolate(step.headers, vars) as Record<string, string> | undefined;
    const opts = {
      headers: step.auth ? { ...ctx.auth.header(step.auth === true ? {} : (interpolate(step.auth, vars) as Record<string, unknown>)), ...headers } : headers,
      query: interpolate(step.query, vars) as Record<string, string> | undefined,
      follow: step.follow,
      ...(step.timeout !== undefined ? { timeout: step.timeout } : {}),
    };
    const gql = step.graphql === undefined ? undefined : (interpolate(typeof step.graphql === "string" ? { query: step.graphql } : step.graphql, vars) as Record<string, unknown>);
    let body =
      gql !== undefined
        ? gql
        : step.json !== undefined
        ? interpolate(step.json, vars)
        : step.form !== undefined
          ? ctx.http.form(interpolate(step.form, vars) as Record<string, string>)
          : step.multipart !== undefined
            ? await multipart(interpolate(step.multipart, vars) as Record<string, unknown>, base)
            : (interpolate(step.body, vars) as string | undefined);
    if (step.webhook) {
      const hook = interpolate(step.webhook, vars) as WebhookOptions;
      const signed = webhookBody(body, hook.provider);
      body = signed.body;
      const url = new URL(path, ctx.http.baseUrl);
      for (const [k, v] of Object.entries(opts.query ?? {})) for (const item of [v].flat()) if (item !== null && item !== undefined) url.searchParams.append(k, String(item));
      opts.headers = { "content-type": signed.type, ...signWebhook(signed.body, { url: url.href, ...hook }), ...opts.headers };
    }
    const e = step.expect;
    const verify = (res: HttpResponse) => {
      // GraphQL servers answer errors with 200, so a status check alone would pass them.
      const expectsErrors = !!e?.json && typeof e.json === "object" && "errors" in (e.json as object);
      if (gql && !expectsErrors && Array.isArray(res.json?.errors) && res.json.errors.length) expect(res).toHaveGraphQLData();
      verifyResponse(res, e, vars, base);
    };
    if (step.concurrency !== undefined) {
      // Each request gets its own body: a URLSearchParams body can only be read once.
      const all = await ctx.http.concurrently(step.concurrency, () => ctx.http.request(method, path, body instanceof URLSearchParams ? new URLSearchParams(body) : body, opts));
      if (e?.statuses !== undefined) expect(all).toHaveStatuses(interpolate(e.statuses, vars) as Record<number, number>);
      all.forEach(verify);
      return;
    }
    const max = e?.queries === undefined ? undefined : (interpolate(e.queries, vars) as number);
    let res!: HttpResponse;
    const queries = await (max === undefined ? undefined : ctx.db.queries(async () => (res = await ctx.http.request(method, path, body, opts))));
    if (!queries) res = await ctx.http.request(method, path, body, opts);
    if (queries && max !== undefined) {
      const ran = queries.withoutTransactions();
      if (ran.length > max) {
        const shapes = ran.shapes().map((s) => `  ${s.count > 1 ? `×${s.count} ` : ""}${s.sql}`);
        throw new Error(`expected at most ${max} SQL statements for ${method} ${path}, the app ran ${ran.length}:\n${shapes.join("\n")}`);
      }
    }
    verify(res);
    capture(step.capture, { status: res.status, json: res.json, text: res.text, headers: Object.fromEntries(res.headers), events: res.events }, vars);
    return;
  },
};

export const submitAction: Action<StepOf<"submit">> = {
  label: (step) => (step.submit === true ? "submit" : `submit ${JSON.stringify(step.submit)}`),
  async run(step, { ctx, vars, base }) {
    const page = ctx.http.history.at(-1);
    if (!page) throw new Error("submit needs a page with a form: request it first, e.g. `- request: GET /signup`");
    const res = await ctx.http.submit(page, {
      button: step.submit === true ? undefined : (interpolate(step.submit, vars) as string),
      form: interpolate(step.form, vars) as string | number | undefined,
      fields: await withFiles(interpolate(step.fields, vars) as Record<string, unknown> | undefined, base),
      headers: interpolate(step.headers, vars) as Record<string, string> | undefined,
      follow: step.follow,
    });
    verifyResponse(res, step.expect, vars, base);
    capture(step.capture, { status: res.status, json: res.json, text: res.text, headers: Object.fromEntries(res.headers), events: res.events }, vars);
    return;
  },
};

export const grpcAction: Action<StepOf<"grpc">> = {
  label: (step) => `gRPC ${step.grpc}`,
  every: (step) => step.every ?? 200,
  async run(step, { ctx, vars, base }) {
    const metadata = interpolate(step.metadata, vars) as Record<string, unknown> | undefined;
    const res = await ctx.grpc.call(interpolate(step.grpc, vars) as string, interpolate(step.message ?? {}, vars), {
      metadata: metadata && Object.fromEntries(Object.entries(metadata).map(([k, v]) => [k, String(v)])),
      ...(step.timeout !== undefined ? { timeout: step.timeout } : {}),
    });
    verifyGrpc(res, step.expect, vars);
    capture(step.capture, { status: res.status, code: res.code, statusMessage: res.statusMessage, message: res.message, messages: res.messages, metadata: res.metadata, trailers: res.trailers }, vars);
    return;
  },
};
