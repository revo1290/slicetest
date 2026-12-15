import type { Draft } from "./draft.js";
import { authFromEnvExample, stubsFromEnvExample } from "./env-example.js";
import type { Project } from "./project.js";

/** SDKs whose API hosts are written into them: a stub with `hosts` answers there. Packages are npm or PyPI names. */
const KNOWN_APIS: { packages: string[]; stub: string; hosts: string[]; env: Record<string, string> }[] = [
  { packages: ["stripe"], stub: "stripe", hosts: ["api.stripe.com"], env: { STRIPE_SECRET_KEY: "sk_test_slicetest", STRIPE_WEBHOOK_SECRET: "whsec_slicetest" } },
  { packages: ["@anthropic-ai/sdk", "anthropic"], stub: "anthropic", hosts: ["api.anthropic.com"], env: { ANTHROPIC_API_KEY: "sk-ant-slicetest" } },
  // Not `google-generativeai`: it speaks gRPC, which this HTTP stub doesn't answer.
  { packages: ["@google/genai", "@google/generative-ai", "google-genai"], stub: "gemini", hosts: ["generativelanguage.googleapis.com"], env: { GEMINI_API_KEY: "slicetest", GOOGLE_API_KEY: "slicetest" } },
  { packages: ["openai"], stub: "openai", hosts: ["api.openai.com"], env: { OPENAI_API_KEY: "sk-slicetest" } },
  { packages: ["resend"], stub: "resend", hosts: ["api.resend.com"], env: { RESEND_API_KEY: "re_slicetest" } },
  { packages: ["@sendgrid/mail", "sendgrid"], stub: "sendgrid", hosts: ["api.sendgrid.com"], env: { SENDGRID_API_KEY: "SG.slicetest" } },
  { packages: ["@slack/web-api", "slack_sdk"], stub: "slack", hosts: ["slack.com"], env: { SLACK_BOT_TOKEN: "xoxb-slicetest" } },
  { packages: ["@octokit/rest", "octokit", "PyGithub"], stub: "github", hosts: ["api.github.com"], env: { GITHUB_TOKEN: "ghp_slicetest" } },
  { packages: ["@vercel/blob"], stub: "blob", hosts: ["vercel.com"], env: { BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_slicetest_slicetest" } },
  { packages: ["twilio"], stub: "twilio", hosts: ["api.twilio.com"], env: { TWILIO_ACCOUNT_SID: "AC00000000000000000000000000000000", TWILIO_AUTH_TOKEN: "slicetest" } },
];

/** A mail catcher in compose already turned `mail` on; a mail library in the app does the same. */
export function detectMail(p: Project, d: Draft) {
  const { deps, python, django } = p;
  if (d.mail) return;
  if (deps.nodemailer || /\b(flask-mail|fastapi-mail|django-anymail)\b/.test(python) || (django && /EMAIL_HOST/.test(django.text))) {
    d.mail = true;
    Object.assign(d.app.env, { SMTP_HOST: "{{mail.host}}", SMTP_PORT: "{{mail.port}}" });
    d.notes.push("mail: the app sends mail; slicetest catches it over SMTP (SMTP_HOST / SMTP_PORT, rename them to what your app reads)");
  }
}

/** What the app talks to besides its database: token issuers, third-party APIs (stubs) and the network note. */
export function detectServices(p: Project, d: Draft) {
  const { deps, python } = p;
  const { env } = d.app;
  const { notes } = d;
  const auth = authFromEnvExample(p, env, notes);
  d.auth = auth;
  const jwtDeps = ["jose", "jsonwebtoken", "passport-jwt", "express-oauth2-jwt-bearer", "express-jwt", "jwks-rsa", "@fastify/jwt", "next-auth"].filter((name) => deps[name]);
  const jwtPython = /\b(pyjwt|python-jose|authlib|fastapi-azure-auth|djangorestframework-simplejwt)\b/i.exec(python)?.[1];
  if (!auth && (jwtDeps.length || jwtPython)) {
    notes.push(
      `auth: ${jwtDeps[0] ?? jwtPython} is a dependency, so the app may verify JWTs. To test with real tokens, add \`auth: true\` and pass {{auth.issuer}} / {{auth.jwks}} / {{auth.audience}} to the variables the app reads`,
    );
  }
  const stubs: Draft["stubs"] = stubsFromEnvExample(p, env, notes);
  d.stubs = stubs;
  const exampleText = p.envExample?.text ?? "";
  for (const api of KNOWN_APIS) {
    const used = api.packages.find((name) => deps[name] || new RegExp(`\\b${name.replace(/[^\w-]/g, "")}\\b`).test(python));
    if (!used) continue;
    if (stubs.some((s) => (typeof s === "string" ? s : s.name) === api.stub)) continue;
    stubs.push({ name: api.stub, hosts: api.hosts });
    // Placeholder credentials for the variables the app is documented to read; the stub doesn't check them.
    for (const [k, v] of Object.entries(api.env)) if (!(k in env) && new RegExp(`^\\s*${k}\\s*=`, "m").test(exampleText)) env[k] = v;
    notes.push(`stubs.${api.stub}: ${used} calls ${api.hosts.join(", ")}; the stub answers there (register its routes in scenarios)`);
  }
    if (deps["@clerk/nextjs"] || deps["@clerk/express"] || deps["@clerk/backend"]) {
    // A publishable key is the Frontend API host, base64-encoded with a trailing "$".
    env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ??= `pk_test_${Buffer.from("clerk.slicetest.test$").toString("base64")}`;
    env.CLERK_SECRET_KEY ??= "sk_test_slicetest";
    d.authClerk = true;
    stubs.push({ name: "clerk", hosts: ["api.clerk.com", "clerk.slicetest.test"] });
    notes.push("auth: Clerk. Sessions are tokens from slicetest's issuer (auth: true); the clerk stub serves its keys at /v1/jwks by itself; scenarios give it the users the app reads (GET /v1/users/:id). See the Clerk section of docs/frameworks.md");
  }
  d.tips.push("calls to URLs written in the code (such as https://api.github.com) can be stubbed: name the host in a stub's `hosts`. With the top-level key `offline: true`, the first run names every host the app calls");
}
