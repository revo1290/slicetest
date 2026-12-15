import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { springBootModules } from "./gradle.js";
import { type Project, subprojects } from "./project.js";
import { pythonAppModule } from "./python.js";

const TODO_COMMAND = "echo 'TODO: the command that starts your app' && exit 1";

/** A fixed Phoenix SECRET_KEY_BASE for tests (it must be at least 64 bytes). */
export const PHOENIX_SECRET = "slicetest-secret-key-base-for-tests-only-".padEnd(64, "0");

/** A fixed Laravel APP_KEY for tests (32 bytes), so encrypted cookies and sessions work without `key:generate`. */
const LARAVEL_KEY = `base64:${Buffer.from("slicetest-app-key-for-tests-only").toString("base64")}`;

/** How to start the app, and what it needs to be told: the first guess that fits the project's files wins. */
export interface AppPlan {
  command: string;
  build?: string;
  readyPath: string;
  scope?: "worker";
  workers?: number;
  readyTimeout?: number;
  env: Record<string, string>;
  /** Build files of a JVM app, kept for the database library check. */
  jvmBuild?: string;
  /** The ASP.NET connection string's name, for the variable that carries the test database. */
  dotnetConnection?: string;
}

/**
 * The Go package to run: `.` when the root is package main, else the one command in `cmd/*`
 * (or the one named server, api, app, web or like the module). Undefined when there is none.
 */
function goMain(root: string, goMod: string): string | undefined {
  const isMain = (dir: string) => {
    try {
      return readdirSync(dir).some((f) => f.endsWith(".go") && !f.endsWith("_test.go") && /^\s*package\s+main\b/m.test(readFileSync(path.join(dir, f), "utf8")));
    } catch {
      return false;
    }
  };
  if (isMain(root)) return ".";
  const cmd = path.join(root, "cmd");
  if (!existsSync(cmd)) return undefined;
  const mains = readdirSync(cmd, { withFileTypes: true }).filter((e) => e.isDirectory() && isMain(path.join(cmd, e.name))).map((e) => e.name).sort();
  const module = /^module\s+(\S+)/m.exec(goMod)?.[1]?.split("/").pop();
  const pick = mains.length === 1 ? mains[0] : ["server", "api", "app", "web", "http", module].find((n) => n && mains.includes(n));
  return pick ? `./cmd/${pick}` : undefined;
}

export async function detectApp(p: Project, notes: string[]): Promise<AppPlan> {
  const { appRoot, has, read, pkg, pm, python, gemfile, composer, mix, phoenix, laravel, symfony, denoConfig, denoTasks, nodeStart, nodeDev, dotnet } = p;
  let dotnetConnection: string | undefined;
  let command = TODO_COMMAND;
  let jvmBuild: string | undefined;
  let build: string | undefined;
  let readyPath = "/";
  let scope: "worker" | undefined;
  let workers: number | undefined;
  let readyTimeout: number | undefined;
  const env: Record<string, string> = { PORT: "{{app.port}}", DATABASE_URL: "{{db.url}}" };
  if (nodeStart) {
    command = pm === "npm" ? "npm start" : `${pm} run start`;
    notes.push(`app: \`${command}\` (package.json start script${pm === "npm" ? "" : `, ${pm} from its lockfile`}). It must listen on $PORT.`);
    if (pkg?.scripts?.build) {
      // Otherwise `next start` and the like serve whatever was built last, and scenarios pass against stale code.
      build = `${pm} run build`;
      notes.push(`app: \`${build}\` once per run, before starting (package.json build script).`);
    }
  } else if (nodeDev) {
    command = `${pm} run dev`;
    notes.push(`app: \`${command}\` (no start script). A production start command is usually faster to boot.`);
  } else if (denoConfig) {
    const task = ["start", "serve", "dev"].find((t) => t in denoTasks);
    const main = ["main.ts", "server.ts", "src/main.ts", "mod.ts"].find(has);
    command = task ? `deno task ${task}` : `deno run --allow-net --allow-env --allow-read ${main ?? "main.ts"}`;
    notes.push(`app: Deno (${denoConfig}), \`${command}\`. It must listen on Deno.env.get("PORT").`);
  } else if (phoenix) {
    // Phoenix reads PORT and DATABASE_URL in config/runtime.exs for prod only; dev.exs hard-codes port 4000.
    command = "mix phx.server";
    build = "mix compile";
    Object.assign(env, { MIX_ENV: "prod", PHX_SERVER: "true", PHX_HOST: "127.0.0.1", SECRET_KEY_BASE: PHOENIX_SECRET });
    readyTimeout = 60_000;
    notes.push("app: Phoenix in MIX_ENV=prod, where config/runtime.exs reads PORT and DATABASE_URL (dev.exs hard-codes them). SECRET_KEY_BASE is a fixed test key. Run `MIX_ENV=prod mix deps.get` once first");
  } else if (mix) {
    command = "mix run --no-halt";
    notes.push("app: Elixir (mix.exs). It must listen on $PORT.");
  } else if (has("manage.py")) {
    command = "python manage.py runserver 127.0.0.1:{{app.port}} --noreload";
    notes.push("app: Django (manage.py)");
  } else if (python.includes("uvicorn") || python.includes("fastapi")) {
    const found = await pythonAppModule(appRoot, "FastAPI");
    const target = found ? `${found.module}:${found.variable}` : "main:app";
    command = `uvicorn ${target} --port {{app.port}}`;
    notes.push(found ? `app: FastAPI/uvicorn, \`${target}\` (${found.file})` : "app: FastAPI/uvicorn. Adjust `main:app` to your module.");
  } else if (python.includes("flask")) {
    const found = await pythonAppModule(appRoot, "Flask");
    // `flask run` looks in app.py and wsgi.py on its own; a factory or `app` / `application` needs only the module.
    const usual = !!found && ["app", "application", "create_app"].includes(found.variable);
    const own = !found || (usual && ["app.py", "wsgi.py"].includes(found.file));
    const target = own ? undefined : usual ? found.module : `${found.module}:${found.variable}`;
    command = `flask ${target ? `--app ${target} ` : ""}run --port {{app.port}}`;
    notes.push(target ? `app: Flask (${found!.file})` : "app: Flask");
  } else if (/\brails\b/.test(gemfile)) {
    // Its own pid file: with the default tmp/pids/server.pid, the second test file's server refuses to start.
    command = "bin/rails server -p {{app.port}} -P tmp/pids/slicetest-{{app.port}}.pid";
    notes.push("app: Rails");
  } else if (dotnet) {
    // Built once, then run without building, so workers don't compile at the same time; launch profiles would override the URL.
    build = `dotnet build ${dotnet.file} -v q`;
    command = `dotnet run --project ${dotnet.file} --no-build --no-launch-profile`;
    delete env.PORT;
    delete env.DATABASE_URL;
    const dir = path.posix.dirname(dotnet.file);
    let settings: { ConnectionStrings?: Record<string, unknown> } = {};
    try {
      settings = JSON.parse((await read(path.posix.join(dir, "appsettings.json"))).replace(/^\uFEFF/, "") || "{}");
    } catch {}
    dotnetConnection = Object.keys(settings.ConnectionStrings ?? {})[0] ?? "DefaultConnection";
    Object.assign(env, { ASPNETCORE_URLS: "http://127.0.0.1:{{app.port}}", ASPNETCORE_ENVIRONMENT: "Development" });
    readyTimeout = 60_000;
    const program = await read(path.posix.join(dir, "Program.cs"));
    const health = /MapHealthChecks\(\s*"([^"]+)"/.exec(program)?.[1];
    if (health) readyPath = health;
    notes.push(`app: ASP.NET Core (${dotnet.file}), built once with \`dotnet build\` and started with \`dotnet run --no-build\` at ASPNETCORE_URLS`);
  } else if (laravel) {
    // `artisan serve` is PHP's built-in server; Laravel reads DB_* (set below, once the engine is known).
    command = "php artisan serve --host=127.0.0.1 --port={{app.port}} --no-reload";
    delete env.PORT;
    delete env.DATABASE_URL;
    Object.assign(env, { APP_ENV: "local", APP_KEY: LARAVEL_KEY, APP_DEBUG: "true", LOG_CHANNEL: "stderr" });
    if (/health:\s*['"]\/up['"]/.test(await read("bootstrap/app.php"))) readyPath = "/up";
    notes.push("app: Laravel (php artisan serve). DB_* variables point Laravel at the test database; APP_KEY is a fixed test key; logs go to stderr so failures show them");
    if (pkg?.scripts?.build) {
      build = `${pm} run build`;
      notes.push(`app: \`${build}\` once per run, before starting: Blade's @vite fails without the manifest it writes`);
    }
  } else if (symfony) {
    command = "php -S 127.0.0.1:{{app.port}} -t public";
    delete env.PORT;
    Object.assign(env, { APP_ENV: "dev", APP_DEBUG: "1" });
    notes.push("app: Symfony, served by PHP's built-in server from public/. Doctrine reads DATABASE_URL");
  } else if (composer && has("public/index.php")) {
    command = "php -S 127.0.0.1:{{app.port}} -t public";
    delete env.PORT;
    notes.push("app: PHP (composer.json), served by PHP's built-in server from public/");
  } else if (has("build.gradle") || has("build.gradle.kts") || has("pom.xml")) {
    const gradle = !has("pom.xml");
    const buildFile = await read(gradle ? (has("build.gradle.kts") ? "build.gradle.kts" : "build.gradle") : "pom.xml");
    const subs = await subprojects(appRoot, gradle);
    // Spring Boot is often applied by a convention plugin in a subproject, so the root build file says nothing.
    const boot = gradle ? await springBootModules(appRoot, buildFile, subs) : undefined;
    jvmBuild = [buildFile, ...subs.map((s) => s.text), ...(boot?.shared.plugins.map((s) => s.text) ?? []), boot?.shared.toml ?? ""].join("\n");
    const wrapper = gradle ? (process.platform === "win32" ? "gradlew.bat" : "./gradlew") : process.platform === "win32" ? "mvnw.cmd" : "./mvnw";
    const tool = has(gradle ? "gradlew" : "mvnw") ? wrapper : gradle ? "gradle" : "mvn";
    if (/spring-boot|org\.springframework\.boot/.test(buildFile) || (boot && (boot.rootApplies || boot.modules.length > 0))) {
      // One module applies the plugin: `./gradlew bootRun` at the root would run every module that has the task.
      const module = boot && !boot.rootApplies && boot.modules.length === 1 ? boot.modules[0] : undefined;
      const task = (name: string) => `${tool} ${module ? `:${module.path.replace(/\//g, ":")}:` : ""}${name} -q`;
      // Built once up front: bootRun / spring-boot:run in several workers would otherwise all compile
      // changed sources at the same moment, and download missing dependencies while the app runs
      // with slicetest's proxy settings (which `offline` refuses). bootJar / package resolve them all.
      build = gradle ? task("bootJar") : `${tool} -q package -DskipTests`;
      command = gradle ? task("bootRun") : `${tool} -q spring-boot:run`;
      // Spring reads these variables (relaxed binding).
      delete env.PORT;
      delete env.DATABASE_URL;
      Object.assign(env, {
        SERVER_PORT: "{{app.port}}",
        SPRING_DATASOURCE_URL: "{{db.jdbcUrl}}",
        SPRING_DATASOURCE_USERNAME: "{{db.user}}",
        SPRING_DATASOURCE_PASSWORD: "{{db.password}}",
      });
      readyTimeout = 120_000;
      // A JVM takes seconds to start: start it once per worker, and only in a couple of workers.
      scope = "worker";
      workers = 2;
      if (/actuator/.test(jvmBuild)) {
        readyPath = "/actuator/health";
        // With probes on, health answers 503 until the runners have run (measured on Boot 2.7, 3.5 and 4.1;
        // 4.x turns them on by itself). The port alone opens before them, so a runner's rows or crash land in a scenario.
        env.MANAGEMENT_ENDPOINT_HEALTH_PROBES_ENABLED = "true";
      } else {
        notes.push("app: without spring-boot-starter-actuator, the app counts as ready once it answers on its port, before its CommandLineRunner and ApplicationRunner beans have run. Add the actuator and run init again, so that it waits on /actuator/health");
      }
      if (module) notes.push(`app: Spring Boot (Gradle), the module :${module.path.replace(/\//g, ":")} applies the Spring Boot plugin${module.via ? ` (through ${module.via})` : ""}`);
      else if (boot && boot.modules.length > 1) {
        notes.push(`app: Spring Boot (Gradle), but several modules apply the Spring Boot plugin (${boot.modules.map((m) => m.path).join(", ")}): bootRun at the root would start them all. Put the one to run in app.build and app.command (\`${tool} :${boot.modules[0]!.path.replace(/\//g, ":")}:bootRun -q\`)`);
      }
      notes.push(`app: Spring Boot (${gradle ? "Gradle" : "Maven"}). SERVER_PORT and SPRING_DATASOURCE_* override application.yml; {{db.jdbcUrl}} is the JDBC URL`);
      notes.push("app: started once per worker (scope: worker) in 2 workers (workers: 2), since the JVM takes seconds to start");
    } else {
      command = gradle ? `${tool} run -q` : `${tool} -q exec:java`;
      notes.push(`app: ${gradle ? "Gradle" : "Maven"} project. Check the command; the app must listen on the port in {{app.port}}`);
    }
  } else if (has("go.mod")) {
    const main = goMain(appRoot, await read("go.mod"));
    // Built once up front, so the workers' `go run` find everything compiled instead of compiling at once.
    build = "go build ./...";
    command = `go run ${main ?? "."}`;
    readyTimeout = 60_000;
    notes.push(
      main && main !== "."
        ? `app: Go (go.mod), the main package in ${main.slice(2)}/. It must listen on $PORT.`
        : main
          ? "app: Go (go.mod). It must listen on $PORT."
          : "app: Go (go.mod), but no main package at the root or in cmd/*/: set the package in app.command (`go run ./cmd/server`). It must listen on $PORT.",
    );
  } else if (has("Cargo.toml")) {
    const cargo = await read("Cargo.toml");
    // Compiled once before the workers start; `cargo run` then only checks that nothing changed.
    build = "cargo build -q";
    command = "cargo run -q";
    readyTimeout = 120_000;
    notes.push(
      /^\[workspace\]/m.test(cargo) && !/^\[package\]/m.test(cargo)
        ? "app: Rust workspace (Cargo.toml): add `-p <crate>` to app.command for the server's crate. It must listen on $PORT."
        : "app: Rust (Cargo.toml), built once with `cargo build`. It must listen on $PORT.",
    );
  } else {
    notes.push("app: couldn't tell how to start the app. Set app.command.");
  }
  return { command, build, readyPath, scope, workers, readyTimeout, env, jvmBuild, dotnetConnection };
}
