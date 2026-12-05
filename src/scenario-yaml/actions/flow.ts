import { expect } from "vitest";
import type { MailFilter } from "../../stubs/mail.js";
import { interpolate } from "../interpolate.js";
import { regexOf } from "../matchers.js";
import { capture, retry, type Action, type StepOf } from "./shared.js";

export const mailAction: Action<StepOf<"mail">> = {
  label: (step) => `mail${Object.entries(step.mail).map(([k, v]) => ` ${k}: ${JSON.stringify(v)}`).join(",")}`,
  waits: true,
  async run(step, { ctx, vars, base }) {
    const filter = Object.fromEntries(
      Object.entries(interpolate(step.mail, vars) as Record<string, unknown>).map(([k, v]) => {
        if (!v || typeof v !== "object") return [k, String(v)];
        const { $regex, $options, ...rest } = v as Record<string, unknown>;
        if ($regex === undefined || Object.keys(rest).length) throw new Error(`mail ${k}: takes a string or { $regex, $options }, got ${JSON.stringify(v)}`);
        return [k, regexOf($regex, $options)];
      }),
    ) as MailFilter;
    const box = ctx.mail;
    await retry(step.within ?? 5000, async () => {
      const found = box.messages(filter);
      if (step.times === undefined ? found.length === 0 : found.length !== step.times) {
        const want = step.times === undefined ? "at least one message" : `${step.times} message(s)`;
        throw new Error(`expected ${want} matching ${JSON.stringify(step.mail)}, got ${found.length}\n${box.describe()}`);
      }
    });
    const last = box.last(filter);
    if (last) capture(step.capture, last as unknown as Record<string, unknown>, vars);
    return;
  },
};

export const logAction: Action<StepOf<"log">> = {
  label: (step) => `log ${step.from ? `from ${step.from} ` : ""}/${step.log}/`,
  waits: true,
  async run(step, { ctx, vars, base }) {
    const target = step.from ? ctx.service(step.from) : ctx.app;
    await target.waitForLog(new RegExp(interpolate(step.log, vars) as string), step.within ?? 5000);
    return;
  },
};

export const setAction: Action<StepOf<"set">> = {
  label: (step) => `set ${Object.keys(step.set).join(", ")}`,
  async run(step, { ctx, vars, base }) {
    for (const [k, v] of Object.entries(step.set)) vars[k] = interpolate(v, vars);
    return;
  },
};

export const checkpointAction: Action<StepOf<"checkpoint">> = {
  label: () => "checkpoint",
  async run(step, { ctx, vars, base }) {
    await ctx.db.checkpoint();
    return;
  },
};

export const snapshotAction: Action<StepOf<"snapshot">> = {
  label: () => "snapshot",
  async run(step, { ctx, vars, base }) {
    expect(await ctx.trace({ keys: step.mask })).toMatchSnapshot();
    return;
  },
};

export const useAction: Action<StepOf<"use">> = {
  label: (step) => `use ${step.use}`,
  // runSteps expands them, running the definition's steps one by one.
  async run() {
    throw new Error("slicetest: use steps are expanded by runSteps");
  },
};
