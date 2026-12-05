import { isMapping, mapping, nonEmptyString, type StepRules } from "./check.js";

const MAIL_KEYS = ["to", "from", "subject", "text", "html"];

export const mail: StepRules = {
  keys: ["times", "within", "capture"],
  before(c) {
    const filter = mapping(c, c.at("mail"), c.raw.mail, "`mail:` must be a mapping such as { to: alice@example.com, subject: Welcome } ({} for any)");
    for (const k of Object.keys(filter)) if (!MAIL_KEYS.includes(k)) c.fail(c.at("mail"), `unknown key "${k}" in mail (allowed: ${MAIL_KEYS.join(", ")})`);
  },
  after: ({ number }) => number("times"),
};

export const log: StepRules = {
  keys: ["from", "within"],
  before: nonEmptyString,
  after({ raw, at, fail }) {
    try {
      new RegExp(raw.log as string);
    } catch (e) {
      fail(at("log"), `\`log\` must be a regular expression: ${(e as Error).message}`);
    }
    if (raw.from !== undefined && typeof raw.from !== "string") fail(at("from"), "`from` must be a service name");
  },
};

export const set: StepRules = {
  keys: [],
  before({ raw, at, fail }) {
    const variables = isMapping(raw.set) ? raw.set : {};
    if (Object.keys(variables).length === 0) fail(at("set"), "`set:` maps variable names to values, e.g. { orderId: \"{{$uuid}}\" }");
    for (const k of Object.keys(variables)) if (!/^[A-Za-z_][\w]*$/.test(k)) fail(at("set"), `"${k}" isn't a variable name (letters, digits and _)`);
  },
};

export const checkpoint: StepRules = {
  keys: [],
  before({ raw, at, fail }) {
    if (raw.checkpoint !== true) fail(at("checkpoint"), "use `checkpoint: true`");
  },
};

export const snapshot: StepRules = {
  keys: ["mask"],
  before({ raw, at, fail }) {
    if (raw.snapshot !== true) fail(at("snapshot"), "use `snapshot: true`");
    if (raw.mask !== undefined && !(Array.isArray(raw.mask) && raw.mask.every((k) => typeof k === "string"))) fail(at("mask"), "`mask:` must be a list of keys, e.g. [token]");
  },
};

export const use: StepRules = {
  keys: ["with"],
  before({ raw, at, fail }) {
    if (typeof raw.use !== "string" || !raw.use) fail(at("use"), "`use:` names a step list from `define:`");
    if (raw.with !== undefined && !isMapping(raw.with)) fail(at("with"), "`with` maps params to values, e.g. { email: a@b.test }");
  },
};
