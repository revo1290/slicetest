// Loaded into Node apps (NODE_OPTIONS=--require) while slicetest intercepts their outbound calls.
// NODE_USE_ENV_PROXY covers fetch and the default agents; libraries that make their own
// http(s).Agent (the Stripe SDK, many API clients) would otherwise go straight to the real
// host. Agents made from here on get the proxy settings too, unless they set their own.
"use strict";
const http = require("node:http");
const https = require("node:https");
const { syncBuiltinESMExports } = require("node:module");

// Not for a subclass with its own `protocol` accessor (agent-base: https-proxy-agent, so gaxios and
// googleapis): Node reads it under proxyEnv before the subclass has set its state, and throws.
// Such agents open their connections themselves, through HTTPS_PROXY when they are proxy agents.
function ownsProtocol(target, base) {
  for (let p = target.prototype; p && p !== base.prototype; p = Object.getPrototypeOf(p)) {
    if (Object.getOwnPropertyDescriptor(p, "protocol")?.get) return true;
  }
  return false;
}

for (const mod of [http, https]) {
  const Original = mod.Agent;
  class Agent extends Original {
    constructor(options = {}) {
      super(ownsProtocol(new.target, Agent) ? options : { proxyEnv: process.env, ...options });
    }
  }
  mod.Agent = Agent;
}
syncBuiltinESMExports();
