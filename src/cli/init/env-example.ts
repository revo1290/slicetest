import type { Project } from "./project.js";

/** Variables that tell the app which token issuer to trust, and what slicetest passes instead. */
const AUTH_VARS: [RegExp, string][] = [
  [/JWKS(_URL|_URI|_ENDPOINT)?$/, "{{auth.jwks}}"],
  [/(ISSUER|ISSUER_URL|ISSUER_BASE_URL|AUTHORITY)$/, "{{auth.issuer}}"],
  [/^(AUTH0|OKTA|KEYCLOAK|COGNITO|OIDC|OAUTH2?|AUTH|JWT)_?(DOMAIN|URL|BASE_URL)$/, "{{auth.issuer}}"],
  [/(AUDIENCE|_AUD)$/, "{{auth.audience}}"],
];

/**
 * `.env.example` variables naming a token issuer (`OIDC_ISSUER`, `AUTH0_DOMAIN`,
 * `JWKS_URL`, `JWT_AUDIENCE`) turn on `auth`, with the variables pointed at
 * slicetest's issuer. Returns whether any was found.
 */
export function authFromEnvExample(p: Project, env: Record<string, string>, notes: string[]) {
  if (!p.envExample) return false;
  const { file, text } = p.envExample;
  const found: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const name = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/.exec(line)?.[1];
    if (!name || name in env) continue;
    const match = AUTH_VARS.find(([re]) => re.test(name));
    // AUDIENCE alone doesn't say the app verifies tokens; it comes along with an issuer or JWKS.
    if (!match) continue;
    env[name] = match[1];
    found.push(name);
  }
  if (!found.some((n) => env[n] !== "{{auth.audience}}")) {
    for (const n of found) delete env[n];
    return false;
  }
  notes.push(`auth: ${found.join(", ")} in ${file} point at slicetest's OpenID issuer; scenarios mint tokens with auth.token({ sub, ... }) or \`auth:\` on a YAML request. An issuer the app expects as a bare domain (Auth0) may need the variable reshaped`);
  return true;
}

/** Hosts that are never third-party APIs to stub. */
const LOCAL_HOST = /^(localhost|127\.|0\.0\.0\.0|\[::1\]|host\.docker\.internal|[\w-]+$)/;

/**
 * `.env.example` lines like `STRIPE_API_BASE=https://api.stripe.com` name the
 * services the app calls: each becomes a stub recorded from that URL, and the
 * variable points the app at the stub.
 */
export function stubsFromEnvExample(p: Project, env: Record<string, string>, notes: string[]) {
  if (!p.envExample) return [];
  const { file, text } = p.envExample;
  const stubs: { name: string; upstream: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*["']?(https?:\/\/[^\s"'#]+)/.exec(line);
    if (!m || m[1]! in env || !/(URL|URI|ENDPOINT|HOST|BASE)$/.test(m[1]!) || /DATABASE|REDIS|MONGO|AMQP|SMTP|MAIL|CALLBACK|REDIRECT|FRONTEND|PUBLIC|APP_URL|SITE_URL|WEBHOOK_URL$/.test(m[1]!)) continue;
    const url = new URL(m[2]!);
    if (LOCAL_HOST.test(url.hostname)) continue;
    const base = url.hostname.split(".").filter((p) => !["api", "www", "com", "io", "net", "org", "co", "dev", "app"].includes(p))[0] ?? url.hostname;
    let name = base.replace(/[^\w-]/g, "-").toLowerCase();
    while (stubs.some((s) => s.name === name)) name += "2";
    stubs.push({ name, upstream: url.origin });
    env[m[1]!] = `{{stub.${name}}}${url.pathname.replace(/\/$/, "")}`;
    notes.push(`stubs.${name}: ${m[1]} in ${file} points at ${url.origin}. Record it once with SLICETEST_RECORD=${name}, or register routes in scenarios`);
  }
  return stubs;
}
