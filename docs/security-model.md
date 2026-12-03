# Security model

slicetest is a development and CI test runner. Run it with trusted project code, configuration, scenarios and container images, under an account and in a workspace dedicated to testing. Commands and test code run with the caller's permissions, and child commands inherit the runner's environment. Use disposable test databases and scoped credentials. The process and state separation described here provides test isolation. Use operating-system or CI isolation to run code you do not trust. Sources: [src/app.ts](../src/app.ts), [src/global-setup.ts](../src/global-setup.ts), [src/scenario.ts](../src/scenario.ts) and [state isolation](state-isolation.md).

## Commands and processes

| Feature | Host or runtime activity | Source |
| --- | --- | --- |
| App and services | Runs `app.command` and `services.<name>.command` with the platform shell, in the configured working directory. Runs `app.build` and `services.<name>.build` as shell commands, including when a source change triggers a rebuild. | [src/app.ts](../src/app.ts), [src/global-setup.ts](../src/global-setup.ts), [src/session.ts](../src/session.ts), [src/vitest.ts](../src/vitest.ts) |
| Database migrations | Runs `db.migrate.command` with the platform shell and the test database URL. The Atlas variant executes the installed `atlas` binary. The SQL variant reads migration files and sends their statements through the database driver. | [src/global-setup.ts](../src/global-setup.ts) |
| Containers | Uses Testcontainers with Docker or Podman to start PostgreSQL, MySQL or configured dependency images. A dependency's `command` runs in its container, and `reset` executes there before each scenario. Ordinary teardown stops the managed containers, except database containers kept for reuse. | [src/container-runtime.ts](../src/container-runtime.ts), [src/db-server.ts](../src/db-server.ts), [src/drivers/postgres.ts](../src/drivers/postgres.ts), [src/drivers/mysql.ts](../src/drivers/mysql.ts), [src/containers.ts](../src/containers.ts), [src/runtime.ts](../src/runtime.ts), [src/global-setup.ts](../src/global-setup.ts) |
| Installed PostgreSQL | Initializes a test cluster with `initdb` and starts or stops it with `pg_ctl`. When invoked as root, these commands run as the existing `postgres` user, falling back to `nobody` if needed. | [src/db-server.ts](../src/db-server.ts), [src/drivers/local-postgres.ts](../src/drivers/local-postgres.ts) |
| Background processes | `session start` launches a detached Node process hosting a Vitest run. A detached Node cleanup process starts when a worker first registers a shell or dependency container, or when the main run starts a non-reused local PostgreSQL cluster. If the registering process exits without teardown, the helper attempts to terminate the registered process trees, remove registered containers with Docker or Podman, and stop and remove the local cluster. The MCP server uses stdio and delegates operations to the session CLI ([what it limits](#the-mcp-server)). | [src/session-cli.ts](../src/session-cli.ts), [src/mcp.ts](../src/mcp.ts), [src/reaper.ts](../src/reaper.ts), [src/app.ts](../src/app.ts), [src/containers.ts](../src/containers.ts), [src/drivers/local-postgres.ts](../src/drivers/local-postgres.ts) |

## The MCP server

`slicetest mcp` exposes the session to an agent, which reads text the app, its stubs and its database produced. Its tools assume that caller may be steered by that text:

| Limit | What remains |
|---|---|
| `session_db` runs one read-only statement (`--sql off` removes raw SQL, `--sql write` lifts the limit). | A superuser's `SELECT` can read server files through functions. Test databases only. |
| `session_save` writes only `*.scenario.yaml` inside the config's directory, resolving links. | It can overwrite another scenario file there with `force`. |
| Arguments are validated against each tool's schema; answers are redacted and capped. | Redaction is by name and shape ([limits](guarantees.md#redaction)). |
| Tools declare `readOnlyHint`, `destructiveHint` and `openWorldHint`; the instructions say that reported text is data, not instructions. | Both are hints: whether to ask the user, and whether to obey injected text, is up to the client and model. |

`session_request` sends requests to the app only, but the app does whatever its code does with them, including calls to hosts no stub intercepts unless `offline: true`. `session_start` runs the config's commands with your permissions, so use the server only in projects you would run yourself.

Sources: [src/mcp.ts](../src/mcp.ts), [src/session.ts](../src/session.ts), [src/db.ts](../src/db.ts), [src/redact.ts](../src/redact.ts).

## Listening ports

slicetest binds the following listeners to IPv4 loopback (`127.0.0.1`). The OS assigns a free port, except when a port is explicitly requested for `slicetest record`.

| Listener | Source |
| --- | --- |
| HTTP stubs | [src/stub.ts](../src/stub.ts) |
| SMTP inbox and OpenID Connect issuer | [src/mail.ts](../src/mail.ts), [src/auth.ts](../src/auth.ts) |
| PostgreSQL/MySQL query log proxy and Neon HTTP adapter | [src/query-log.ts](../src/query-log.ts), [src/neon.ts](../src/neon.ts) |
| HTTP(S) interception proxy and inbound `slicetest record` proxy | [src/intercept.ts](../src/intercept.ts), [src/record.ts](../src/record.ts) |
| Session control HTTP server, with bearer-token authentication | [src/session.ts](../src/session.ts) |
| Managed PostgreSQL installed on the host, initialized with PostgreSQL's `trust` authentication | [src/drivers/local-postgres.ts](../src/drivers/local-postgres.ts) |

For apps and services, slicetest allocates a port and uses a loopback URL to reach them. Each process chooses its own bind address. Testcontainers publishes container ports through the container runtime, whose network settings determine where those ports are accessible. Use loopback listeners and appropriate runtime settings for isolated test environments. Sources: [src/app.ts](../src/app.ts), [src/containers.ts](../src/containers.ts), [src/drivers/postgres.ts](../src/drivers/postgres.ts), [src/drivers/mysql.ts](../src/drivers/mysql.ts).

## Files and cleanup

| Data | Location and lifetime | Source |
| --- | --- | --- |
| Interception CA and leaf keys | A test CA is generated on first use and kept in the interceptor's Node process for that process's lifetime. CA and leaf private keys stay in memory. | [src/x509.ts](../src/x509.ts), [src/intercept.ts](../src/intercept.ts) |
| CA certificates and trust store | A `slicetest-intercept-*` directory under the OS temp directory contains `ca.pem`, `extra-ca.pem`, `ca-bundle.pem` and `truststore.p12`. The bundle and PKCS#12 store contain the test CA, Node's public root certificates and the CA certificates slicetest found on the machine (the files named by `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE` and `SSL_CERT_DIR`, the OS store, the JVM trust store, `network.ca`); `extra-ca.pem` holds the test CA and those found certificates. Only certificates are read from a Java trust store, never its keys. App and service environment variables point at those files. The proxy removes the directory on normal close on a best-effort basis; it may remain after an interrupted run. System trust stores are left untouched. | [src/intercept.ts](../src/intercept.ts), [src/x509.ts](../src/x509.ts), [src/runtime.ts](../src/runtime.ts) |
| Template and worker databases | PostgreSQL and MySQL store them on the selected database server. SQLite stores database files under the OS temp directory (`slicetest-sqlite-*` or `slicetest-sqlite` for reuse). Local PostgreSQL stores cluster data and logs under an OS temp directory (`slicetest-pg-*`, or a stable per-installation and per-user directory for reuse). Normal teardown removes disposable SQLite storage, stops and removes disposable local clusters or containers, or drops the run's databases on a shared server. Cached templates under `db.reuse` stay available for later runs. A later shared-server run attempts to remove run databases older than 24 hours based on their names. | [src/global-setup.ts](../src/global-setup.ts), [src/runtime.ts](../src/runtime.ts), [src/drivers/local-postgres.ts](../src/drivers/local-postgres.ts), [src/drivers/sqlite.ts](../src/drivers/sqlite.ts), [src/drivers/postgres.ts](../src/drivers/postgres.ts), [src/drivers/mysql.ts](../src/drivers/mysql.ts) |
| Session token and diagnostics | Beside the project's config, `node_modules/.cache/slicetest/session.json` stores the control URL and a random 24-byte bearer token encoded as hex. It and `session.log` are created readable and writable by their owner only (mode `0600`; Windows applies the directory's permissions instead). The setup, token included, is passed to the Vitest worker, not left in the environment that `build` and migration commands inherit. `session-ready.json` holds the URLs only. `session stop` removes `session.json`; the readiness file and `session.log` remain until a new start replaces them or they are removed. An interrupted session can leave the state file behind. | [src/session-cli.ts](../src/session-cli.ts), [src/session.ts](../src/session.ts), [src/session-file.ts](../src/session-file.ts) |
| Recordings and saved scenarios | Recording a stub can persist request paths, query parameters, bodies and upstream responses, by default in `recordings/<name>.yaml`. The CLI can also write scenarios from observed or supplied traffic. Credentials are [redacted](guarantees.md#redaction) by name and shape; secrets typed into `session` requests stay in saved scenarios, which list where. Review generated YAML, logs and CI output for sensitive data before sharing. | [src/config.ts](../src/config.ts), [src/recording.ts](../src/recording.ts), [src/global-setup.ts](../src/global-setup.ts), [src/record.ts](../src/record.ts), [src/session.ts](../src/session.ts), [src/ci.ts](../src/ci.ts) |

## Outbound connections

| When | Traffic | Source |
| --- | --- | --- |
| Containers | The runtime can pull missing database and dependency images from the configured registries. For a remote container runtime, Testcontainers connects to that runtime. | [src/db-server.ts](../src/db-server.ts), [src/container-runtime.ts](../src/container-runtime.ts), [src/drivers/postgres.ts](../src/drivers/postgres.ts), [src/drivers/mysql.ts](../src/drivers/mysql.ts), [src/containers.ts](../src/containers.ts) |
| Test endpoints | For `db.url` or `SLICETEST_DATABASE_URL`, the runner uses the supplied credentials to manage test databases on the selected server, and scenario HTTP requests can target explicit URLs. App, service, build and migration commands can also initiate their own network traffic. | [src/global-setup.ts](../src/global-setup.ts), [src/drivers/postgres.ts](../src/drivers/postgres.ts), [src/drivers/mysql.ts](../src/drivers/mysql.ts), [src/query-log.ts](../src/query-log.ts), [src/http.ts](../src/http.ts), [src/app.ts](../src/app.ts) |
| Stub recording | With `SLICETEST_RECORD`, a selected stub can forward calls that lack a matching route or recording to its configured `upstream`, through the same upstream proxy. This can send request headers, query parameters and bodies to a real service. An ordinary run replays stored responses. The separate `slicetest record` proxy forwards incoming requests to its configured target. | [src/config.ts](../src/config.ts), [src/runtime.ts](../src/runtime.ts), [src/recording.ts](../src/recording.ts), [src/record.ts](../src/record.ts) |
| `hosts` interception and `offline` | Proxy-aware clients send requests for configured hosts to stubs. The proxy forwards plain HTTP and tunnels TLS to unmatched hosts unless `offline: true` is set, directly or through the upstream proxy (`network.proxy`, else `HTTPS_PROXY` / `HTTP_PROXY`, except `NO_PROXY` hosts). `offline` applies only to requests that go through this proxy. Clients that bypass the proxy, direct recording traffic and container pulls are outside this control. | [src/config.ts](../src/config.ts), [src/runtime.ts](../src/runtime.ts), [src/intercept.ts](../src/intercept.ts), [src/recording.ts](../src/recording.ts), [src/containers.ts](../src/containers.ts) |

Credentials in the upstream proxy's URL are sent only to that proxy, as `Proxy-Authorization: Basic` on the `CONNECT` request or on a plain HTTP request it forwards, never inside a tunnel; messages and `doctor` show the URL with the password replaced by `***`. With an `http://` proxy, Basic credentials cross the network in clear text, as with any client using that proxy.

slicetest's own code has no telemetry or usage reporting to a remote collector. Diagnostics go to local output or files. On GitHub Actions, slicetest emits workflow annotations and can append to the runner's job summary file. Commands and tools started by slicetest have their own network behavior. Sources: [src/cli.ts](../src/cli.ts), [src/global-setup.ts](../src/global-setup.ts), [src/session-cli.ts](../src/session-cli.ts), [src/ci.ts](../src/ci.ts).
