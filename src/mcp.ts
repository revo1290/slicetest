/**
 * `npx slicetest mcp`: the `session` commands as MCP tools, over stdio. The same functions as the CLI
 * run each tool; this file only maps tool arguments to them.
 */
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { packageVersion } from "./cli-run.js";
import { runSessionAction, sessionConfig, type SessionAction } from "./session-cli.js";

interface Tool {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  action: (args: Record<string, any>) => SessionAction;
}

const headers = { type: "object", additionalProperties: { type: "string" }, description: "Request headers, e.g. { \"Accept-Language\": \"ja\" }" };
const format = { type: "string", enum: ["text", "json"], description: "text (default): the report as the CLI prints it. json: the same as structured data." };

export const TOOLS: Tool[] = [
  {
    name: "session_start",
    description:
      "Start the app with its database, stubs and services as slicetest runs them, and keep them running. Returns once the app is ready (or its output when it doesn't start). Call before the other session tools.",
    inputSchema: { type: "object", properties: {} },
    action: () => ({ command: "start" }),
  },
  {
    name: "session_request",
    description:
      "Send an HTTP request to the running app (or, with method gRPC, call its gRPC API: path is package.Service/Method, json the message, headers the metadata). Returns the response and, for this request only: database changes (rows inserted, updated, deleted), calls the app made to stubbed services (an unmatched one with the closest route), OpenAPI mismatches, SQL, mail and the app's output. A change to the app's source restarts it first. Read the whole report: extra rows, repeated stub calls and N+1 queries show there.",
    inputSchema: {
      type: "object",
      properties: {
        method: { type: "string", description: "GET, POST, PUT, PATCH, DELETE, …, or gRPC" },
        path: { type: "string", description: "Path and query on the app, e.g. /polls?limit=5; for gRPC, package.Service/Method" },
        json: { description: "A JSON body (any JSON value)" },
        form: { type: "string", description: "A form body, url-encoded: a=1&b=2" },
        body: { type: "string", description: "A raw body (set content-type in headers)" },
        headers,
        auth: { description: "true, or the claims of a bearer token from the config's `auth` issuer, e.g. { \"sub\": \"u1\" }", anyOf: [{ type: "boolean" }, { type: "object" }] },
        format,
      },
      required: ["method", "path"],
    },
    action: (a) => ({ command: "request", method: a.method, path: a.path, json: a.json, form: a.form, body: a.body, headers: a.headers, ...(a.auth ? { auth: a.auth } : {}) }),
  },
  {
    name: "session_stub",
    description:
      "Make a stub (declared in the config's `stubs`) answer calls to METHOD path with this reply, until session_reset. On a gRPC stub, method is gRPC, path package.Service/Method, body the reply message (a list for a server stream) and a status such as UNAVAILABLE answers with that error. Kept as a step by session_save.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The stub's name in the config" },
        method: { type: "string" },
        path: { type: "string", description: "Path on the stub; `:id` segments match any value" },
        status: { description: "Default 200; on a gRPC stub, an error status such as UNAVAILABLE", anyOf: [{ type: "integer" }, { type: "string" }] },
        body: { description: "The reply body: JSON, or a string sent as it is" },
        headers,
        times: { type: "integer", description: "Answer only this many calls" },
      },
      required: ["name", "method", "path"],
    },
    action: (a) => ({ command: "stub", name: a.name, method: a.method, path: a.path, status: a.status ?? 200, body: a.body, headers: a.headers, times: a.times }),
  },
  {
    name: "session_make",
    description: "Insert rows that fit the schema: give only the columns that matter; required columns and parent rows are filled in. Returns the rows as stored.",
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string" },
        rows: { description: "One row's columns, or a list of rows", anyOf: [{ type: "object" }, { type: "array", items: { type: "object" } }] },
        count: { type: "integer", description: "Make this many rows like `rows` (one row)" },
      },
      required: ["table"],
    },
    action: (a) => ({ command: "make", table: a.table, rows: a.rows, count: a.count }),
  },
  {
    name: "session_db",
    description: "Read the session's database: a table's rows (optionally filtered), or the result of a SQL query.",
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string" },
        where: { type: "object", description: "Column values to filter on" },
        limit: { type: "integer" },
        sql: { type: "string", description: "A query, instead of table" },
      },
    },
    action: (a) => ({ command: "db", table: a.table, sql: a.sql, where: a.where, limit: a.limit }),
  },
  {
    name: "session_reset",
    description: "Empty the database back to the migrated schema and seed, clear stub routes and cookies, and forget the steps so far (session_save starts from here).",
    inputSchema: { type: "object", properties: {} },
    action: () => ({ command: "reset" }),
  },
  {
    name: "session_save",
    description:
      "Write the stubs, rows and requests since session_start or the last session_reset as a YAML scenario (scenarios/<name>.scenario.yaml), with what the app answered as the expectations. Review and tighten them: they are what the app did, not what it should do.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The scenario's name, e.g. polls-create" },
        out: { type: "string", description: "The file, relative to the config's directory" },
        force: { type: "boolean", description: "Overwrite an existing file" },
      },
      required: ["name"],
    },
    action: (a) => ({ command: "save", name: a.name, out: a.out, force: a.force }),
  },
  {
    name: "session_status",
    description: "Whether a session is running, the app's and stubs' URLs, and how many steps session_save would write.",
    inputSchema: { type: "object", properties: {} },
    action: () => ({ command: "status" }),
  },
  {
    name: "session_stop",
    description: "Stop the session's app, services, stubs and database.",
    inputSchema: { type: "object", properties: {} },
    action: () => ({ command: "stop" }),
  },
];

/** Answer one tool call; failures come back as an error result the agent can read, not a protocol error. */
export async function callTool(name: string, args: Record<string, unknown> = {}, configFile?: string) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { content: [{ type: "text" as const, text: `slicetest: unknown tool "${name}"` }], isError: true };
  try {
    const action = Object.fromEntries(Object.entries(tool.action(args)).filter(([, v]) => v !== undefined)) as SessionAction;
    const result = await runSessionAction(sessionConfig(configFile), action);
    const text = args.format === "json" ? JSON.stringify(result.value, null, 2) : result.text;
    return { content: [{ type: "text" as const, text }], ...(result.ok ? {} : { isError: true }) };
  } catch (e) {
    return { content: [{ type: "text" as const, text: (e as Error).message }], isError: true };
  }
}

/** Serve the tools on `transport` (stdio when not given) until the client disconnects. */
export async function serveMcp(configFile?: string, transport?: Transport) {
  let sdk: [typeof import("@modelcontextprotocol/sdk/server/index.js"), typeof import("@modelcontextprotocol/sdk/types.js")];
  try {
    sdk = await Promise.all([import("@modelcontextprotocol/sdk/server/index.js"), import("@modelcontextprotocol/sdk/types.js")]);
  } catch (e) {
    throw new Error(`slicetest mcp needs the MCP SDK: npm i -D @modelcontextprotocol/sdk (${(e as Error).message})`);
  }
  const [{ Server }, { CallToolRequestSchema, ListToolsRequestSchema }] = sdk;
  // The low-level Server: the tools' schemas are plain JSON Schema, so no zod in this package.
  const server = new Server(
    { name: "slicetest", version: await packageVersion() },
    {
      capabilities: { tools: {} },
      instructions:
        "Check a backend change against the running app: session_start, then session_request for each request and read the whole report (database changes, stub calls, SQL, app output). Fix and repeat; source changes restart the app. session_save writes the steps as a YAML scenario whose expectations need review. session_stop at the end.",
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS.map(({ action: _, ...t }) => t) }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => callTool(req.params.name, req.params.arguments ?? {}, configFile));
  if (!transport) {
    const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
    transport = new StdioServerTransport();
  }
  await server.connect(transport);
  return server;
}
