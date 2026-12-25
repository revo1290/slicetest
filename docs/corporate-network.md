# Corporate networks and closed networks

On a company laptop or CI runner, outbound traffic often has to go through a proxy, and that proxy often inspects TLS with certificates signed by the company's own CA. This page covers what slicetest does there by itself, what to set when that isn't enough, and how to run without reaching the internet at all.

What touches the network in a run:

| | Goes through | Settings |
|---|---|---|
| The app's calls to hosts no stub answers, with `hosts`, `offline` or `db.neon` | slicetest's proxy, then the upstream proxy | [Proxy](#the-upstream-proxy), [CAs](#the-companys-ca) |
| A recording stub forwarding to its `upstream` (`SLICETEST_RECORD`) | the upstream proxy | the same |
| Pulling `db.image` and `containers.*.image` | the container runtime, with its own settings | [Images](#container-images-and-a-registry-mirror) |
| Your editor fetching the JSON Schema of `*.scenario.yaml` | nothing: it's a file in `node_modules` | [Schema](#editor-completion-offline) |
| The app's calls to the URL of a stub (`{{stub.name}}`), the database, `{{service.*}}` | localhost only | none |

Without `hosts`, `offline`, `db.neon` or a recording, slicetest makes no outbound connection for the app: it reaches its stubs through the URLs in `app.env`, and the app's own calls to real services don't go through slicetest; they follow the app's proxy settings.

## The upstream proxy

slicetest reads the proxy from its own environment, as curl does: `https_proxy` / `HTTPS_PROXY` for HTTPS, `http_proxy` / `HTTP_PROXY` for plain HTTP, and `no_proxy` / `NO_PROXY` for the hosts reached directly. Calls the app makes to hosts no stub answers, and a recording stub's calls to its upstream, go through that proxy (`CONNECT` for HTTPS, the absolute URL for HTTP). Hosts no stub answers are still listed in the failure output; one that couldn't be reached says why (`not reached: the upstream proxy http://proxy.example.com:8080 (HTTPS_PROXY) asks for credentials (407) …`).

The app itself is started with slicetest's proxy in `HTTPS_PROXY` and only localhost in `NO_PROXY`, so that calls to intercepted hosts reach their stubs even when `NO_PROXY` covers them. slicetest applies the original `NO_PROXY` when it passes a call on.

To set the proxy in the config instead, or to ignore the environment:

```yaml
network:
  proxy: http://proxy.example.com:8080   # replaces HTTPS_PROXY / HTTP_PROXY; false connects directly
  noProxy: [internal.example.com, .corp.example.com, 10.0.0.0/8]   # replaces NO_PROXY
```

`noProxy` entries (and `NO_PROXY`'s) are host names, which cover their subdomains (`internal.example.com` matches `api.internal.example.com`; a leading `.` or `*.` means the same), `*` for every host, IP addresses, CIDR ranges and `host:port`. Localhost and `127.0.0.0/8` are always reached directly.

**Credentials.** Put them in the URL, `http://user:password@proxy.example.com:8080` (percent-encode `@` and `:` in them), in the environment variable or in `network.proxy`; slicetest sends them as `Proxy-Authorization: Basic` and hides the password in every message. Prefer the environment variable for a password: the config is usually committed.

**Not supported:** PAC files (`proxy.pac`, WPAD), NTLM, Kerberos and other negotiated authentication, and SOCKS proxies (`socks5://` is refused with a message). For those, run a local proxy that speaks them to the company proxy and plain HTTP to slicetest, such as px or Cntlm, and point `HTTPS_PROXY` (or `network.proxy`) at it.

## The company's CA

A TLS-inspecting proxy presents its own certificate for every host, signed by the company's CA, which the machine is set up to trust. When slicetest replaces the app's trust settings to add its own CA (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, and the JVM's trust store in `JAVA_TOOL_OPTIONS`), the files it writes also hold every CA it finds on the machine, so calls through that proxy still verify:

- the files named by `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE` and `CURL_CA_BUNDLE`, and the certificates in `SSL_CERT_DIR`, as slicetest's environment has them;
- the operating system's store (Windows, the macOS keychain, the OpenSSL directories on Linux) on Node.js 22.15+ / 23.10+; on older versions, the usual Linux bundle files only;
- the JVM's trust store: `-Djavax.net.ssl.trustStore` in `JAVA_TOOL_OPTIONS`, `JDK_JAVA_OPTIONS` or `_JAVA_OPTIONS` (with `-Djavax.net.ssl.trustStorePassword`), else `jssecacerts` or `cacerts` under `JAVA_HOME`, where IT departments often add the company CA. JKS, JCEKS and PKCS#12 are read, PKCS#12 unencrypted or encrypted with PBES2 (what current JDKs write) or 3DES; a store whose certificates are encrypted with RC2 (older JDKs' keytool, or `-J-Dkeystore.pkcs12.legacy`) can't be decrypted by Node.js and is left out with a warning;
- `network.ca`, for a CA that is none of those places (PEM or DER, paths relative to the config file):

```yaml
network:
  ca: [certs/corp-root.pem]
```

A file in the environment that can't be read is left out with a warning at the start of the run; a `network.ca` file that can't be read fails the run, naming it. Recording stubs trust the same set. Certificates the JVM can't load are left out of its trust store, as one of them would make the whole store unreadable.

## Container images and a registry mirror

Images are pulled by the container runtime, not by slicetest, so slicetest's `HTTPS_PROXY` doesn't reach them. Set the proxy where the runtime reads it: for Docker Engine, the daemon's proxy configuration ("Daemon proxy configuration" in Docker's documentation); for Docker Desktop, its proxy settings; for Podman, the environment of `podman` (or of the Podman machine).

For a company registry that mirrors Docker Hub, set `TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX`, which Testcontainers puts in front of every Docker Hub image without a registry of its own: with `TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX=registry.example.com/dockerhub/`, `postgres:19-alpine` is pulled as `registry.example.com/dockerhub/postgres:19-alpine`. Or name the mirror's image yourself in `db.image` and `containers.<name>.image`. Log in to the registry with `docker login` / `podman login` as usual.

`npx slicetest doctor` checks each image is there or can be pulled, and shows the name it would pull.

## Without containers

When images can't be pulled at all:

- `db.server: local` starts PostgreSQL from binaries installed on the machine ([Without Docker](databases.md#without-docker-postgresql-installed-on-the-machine)); `auto`, the default, does so by itself when no container runtime answers.
- `db.engine: sqlite` needs nothing but Node.js 22.5+.
- `db.url` / `SLICETEST_DATABASE_URL` uses a database server you already have.

## Running without the internet

- `offline: true` refuses every call of the app to a host no stub answers, so a forgotten stub fails the scenario instead of reaching out.
- Record a service once where it's reachable (`SLICETEST_RECORD=<stub>`, or `npx slicetest import` from a HAR file), commit the recordings, and later runs replay them without connecting anywhere.
- slicetest itself sends nothing anywhere: no telemetry, no update check.

## Editor completion offline

`slicetest init`, `gen`, `record` and `session save` write `# yaml-language-server: $schema=…` with the path of the schema in the installed package, relative to the file (`../node_modules/slicetest/schema/scenario.schema.json`), which yaml-language-server (VS Code's YAML extension) resolves from the file's folder. It works without a network and always matches the installed version. When slicetest isn't installed in the project (run with `npx` from a cache), they write the URL of the version that wrote them, `https://unpkg.com/slicetest@<version>/schema/…`, which needs the network.

For files written before, replace the URL on their first line with the relative path.

## Checking it: `npx slicetest doctor`

For a project that uses `hosts`, `offline`, `db.neon`, recordings or `network`, `doctor` reports the CAs it found besides the public roots and where, the upstream proxy (it opens a tunnel to a recording stub's upstream through it when there is one, which checks the credentials too, else checks the proxy answers), files in the environment it had to leave out, and each image.

```
  ✓ 1 CA certificate(s) trusted besides the public roots
      from NODE_EXTRA_CA_CERTS /etc/corp/root.pem (1); the app gets them in its trust settings
  ✓ upstream proxy http://jane:***@proxy.example.com:8080 (HTTPS_PROXY)
      CONNECT api.stripe.com:443 went through; reached directly: .corp.example.com
  ✗ can't pull image postgres:19-alpine
      … The container runtime pulls with its own proxy settings, not slicetest's: …
```
