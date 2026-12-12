import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

/** What a project's files say, read once; the steps of `detect` ask this and never touch the disk for the same fact twice. */
export interface Project {
  root: string;
  /** The app's directory under `root` when it isn't the root itself (backend/, server/, …); everything about the app is read there. */
  appDir: string;
  appRoot: string;
  has: (p: string) => boolean;
  read: (p: string) => Promise<string>;
  pkg?: PackageJson;
  deps: Record<string, string>;
  python: string;
  gemfile: string;
  composer?: { require?: Record<string, string>; "require-dev"?: Record<string, string> };
  php: Record<string, string>;
  laravel: boolean;
  symfony: boolean;
  mix: string;
  phoenix: boolean;
  denoConfig?: string;
  denoTasks: Record<string, unknown>;
  pm: "bun" | "pnpm" | "yarn" | "npm";
  nodeStart: boolean;
  nodeDev: boolean;
  dotnet?: { file: string; text: string };
  nuget: Set<string>;
  /** The Django settings file, its text, and whether it names its own database instead of reading DATABASE_URL. */
  django?: { file: string; text: string; pinned: boolean };
  /** The `.env.example` (or sample, template, dist) next to the app. */
  envExample?: { file: string; text: string };
}

interface PackageJson {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

/** Files that mark a directory as an app slicetest can start. */
const APP_MARKERS = ["manage.py", "requirements.txt", "pyproject.toml", "Gemfile", "go.mod", "Cargo.toml", "build.gradle", "build.gradle.kts", "pom.xml", "composer.json", "mix.exs", "deno.json", "deno.jsonc"];

/** Where monorepos usually keep the server, when the root isn't one. */
const APP_DIRS = ["backend", "server", "api", "app", "service"];

export function runnable(dir: string) {
  if (APP_MARKERS.some((f) => existsSync(path.join(dir, f)))) return true;
  try {
    if (readdirSync(dir).some((f) => f.endsWith(".csproj") || f.endsWith(".sln") || f.endsWith(".slnx"))) return true;
  } catch {}
  try {
    const scripts = (JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as { scripts?: Record<string, string> }).scripts ?? {};
    return !!(scripts.start || scripts.dev);
  } catch {
    return false;
  }
}

const ENV_EXAMPLES = [".env.example", ".env.sample", ".env.template", ".env.dist"];

/** Build files of a Gradle or Maven multi-project build (two levels down), with the subproject's directory relative to `dir` (`services/orders`). */
export async function subprojects(dir: string, gradle: boolean) {
  const names = gradle ? ["build.gradle", "build.gradle.kts"] : ["pom.xml"];
  const found: { path: string; text: string }[] = [];
  const walk = async (d: string, depth: number) => {
    if (depth > 2) return;
    for (const entry of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || ["build", "target", "node_modules", "src", "gradle"].includes(entry.name)) continue;
      const sub = path.join(d, entry.name);
      for (const n of names) if (existsSync(path.join(sub, n))) found.push({ path: path.relative(dir, sub).split(path.sep).join("/"), text: await readFile(path.join(sub, n), "utf8") });
      await walk(sub, depth + 1);
    }
  };
  await walk(dir, 1);
  return found;
}

/**
 * What a Gradle build shares between its modules: the precompiled script plugins of `build-logic/` and
 * `buildSrc/` (a convention plugin's id is its file name, behind the `package` of the script if it has one)
 * and the plugin aliases of the version catalog.
 */
export async function gradleShared(dir: string) {
  const plugins: { id: string; text: string; from: string }[] = [];
  const walk = async (d: string, depth: number, from: string) => {
    if (depth > 6) return;
    for (const entry of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      const file = path.join(d, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".") && !["build", "node_modules"].includes(entry.name)) await walk(file, depth + 1, from);
        continue;
      }
      const m = /^(.+)\.gradle(?:\.kts)?$/.exec(entry.name);
      // build.gradle(.kts) and settings.gradle(.kts) of the build itself are not plugins.
      if (!m || ["build", "settings"].includes(m[1]!) || !file.split(path.sep).includes("src")) continue;
      const text = await readFile(file, "utf8");
      const pkg = /^\s*package\s+([\w.]+)/m.exec(text)?.[1];
      plugins.push({ id: pkg ? `${pkg}.${m[1]}` : m[1]!, text, from });
    }
  };
  for (const build of ["build-logic", "buildSrc"]) await walk(path.join(dir, build), 0, build);
  const toml = await readFile(path.join(dir, "gradle", "libs.versions.toml"), "utf8").catch(() => "");
  const section = /^\[plugins\]\s*$([\s\S]*?)(?=^\[|$(?![\s\S]))/m.exec(toml)?.[1] ?? "";
  const aliases = [...section.matchAll(/^\s*([\w.-]+)\s*=\s*(?:\{[^}]*\bid\s*=\s*"([^"]+)"|"([^":]+)(?::[^"]*)?")/gm)].map((m) => ({ key: m[1]!, id: m[2] ?? m[3]! }));
  return { plugins, aliases, toml };
}

/** The ASP.NET Core project (Sdk="Microsoft.NET.Sdk.Web") in `dir` or two levels below it (src/Api/Api.csproj). */
async function findWebProject(dir: string) {
  const found: { file: string; text: string }[] = [];
  const walk = async (d: string, depth: number) => {
    for (const entry of await readdir(path.join(dir, d), { withFileTypes: true }).catch(() => [])) {
      const rel = d ? `${d}/${entry.name}` : entry.name;
      if (entry.isFile() && entry.name.endsWith(".csproj")) found.push({ file: rel, text: await readFile(path.join(dir, rel), "utf8") });
      else if (entry.isDirectory() && depth < 2 && !entry.name.startsWith(".") && !["bin", "obj", "node_modules", "tests", "test"].includes(entry.name)) await walk(rel, depth + 1);
    }
  };
  await walk("", 0);
  // Test projects reference the web project too; the web SDK is what marks the app.
  return found.find((p) => /Sdk="Microsoft\.NET\.Sdk\.Web"/.test(p.text) && !/\.Tests?\.csproj$/.test(p.file));
}

/** Settings that take their database from the environment. */
const READS_DATABASE_URL = /dj_database_url|DATABASE_URL|\benv\.db(_url)?\(/;

export async function readProject(root: string, notes: string[]): Promise<Project> {
  // The app may live in a subdirectory (backend/, server/, …); everything about the app is read there.
  const appDir = runnable(root) ? "" : (APP_DIRS.find((d) => runnable(path.join(root, d))) ?? "");
  if (appDir) notes.push(`app: in ${appDir}/ (app.cwd); commands for it run there`);
  const appRoot = path.join(root, appDir);
  const has = (p: string) => existsSync(path.join(appRoot, p));
  const read = async (p: string) => (has(p) ? readFile(path.join(appRoot, p), "utf8") : "");
  const readJson = async (name: string) => {
    try {
      return JSON.parse(await read(name)) as unknown;
    } catch (e) {
      throw new Error(`slicetest init: ${name} isn't valid JSON (${(e as Error).message}); fix it, or run init from the folder of the app`);
    }
  };
  const pkg = has("package.json") ? ((await readJson("package.json")) as PackageJson) : undefined;
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  const python = `${await read("requirements.txt")}\n${await read("pyproject.toml")}`.toLowerCase();
  const gemfile = await read("Gemfile");
  const composer = has("composer.json") ? ((await readJson("composer.json")) as Project["composer"]) : undefined;
  const php = { ...composer?.require, ...composer?.["require-dev"] };
  const laravel = !!php["laravel/framework"] && has("artisan");
  const symfony = !laravel && !!php["symfony/framework-bundle"] && has("bin/console");
  const mix = await read("mix.exs");
  const phoenix = /:phoenix\b/.test(mix);
  const denoConfig = has("deno.json") ? "deno.json" : has("deno.jsonc") ? "deno.jsonc" : undefined;
  let denoTasks: Record<string, unknown> = {};
  try {
    denoTasks = denoConfig ? ((JSON.parse((await read(denoConfig)).replace(/^\s*\/\/.*$/gm, "")) as { tasks?: Record<string, unknown> }).tasks ?? {}) : {};
  } catch {}
  // The package manager the lockfile belongs to runs the scripts (Bun scripts may call `bun` itself).
  const pm = has("bun.lock") || has("bun.lockb") ? "bun" : has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : "npm";
  // Laravel's skeleton ships `dev: vite`, and Rails or Django projects often keep their frontend's scripts here too.
  const serverFramework = laravel || symfony || phoenix || has("manage.py") || /\brails\b/.test(gemfile);
  const nodeStart = !serverFramework && !!pkg?.scripts?.start;
  const nodeDev = !serverFramework && !!pkg?.scripts?.dev && !/^\s*(vite|webpack|encore|parcel|rollup|esbuild)\b/.test(pkg.scripts.dev);
  const dotnet = !nodeStart && !nodeDev ? await findWebProject(appRoot) : undefined;
  const nuget = new Set([...(dotnet?.text.matchAll(/<PackageReference\s+Include="([^"]+)"/g) ?? [])].map((m) => m[1]!.toLowerCase()));
  const settings = has("manage.py") ? await djangoSettings(appRoot) : undefined;
  const settingsText = settings ? await read(settings) : "";
  const django = settings ? { file: settings, text: settingsText, pinned: has(settings) && !READS_DATABASE_URL.test(settingsText) } : undefined;
  const exampleFile = ENV_EXAMPLES.find(has);
  const envExample = exampleFile ? { file: exampleFile, text: await read(exampleFile) } : undefined;
  return { root, appDir, appRoot, has, read, pkg, deps, python, gemfile, composer, php, laravel, symfony, mix, phoenix, denoConfig, denoTasks, pm, nodeStart, nodeDev, dotnet, nuget, django, envExample };
}

async function djangoSettings(root: string) {
  const manage = await readFile(path.join(root, "manage.py"), "utf8").catch(() => "");
  const named = /DJANGO_SETTINGS_MODULE["'],\s*["']([\w.]+)["']/.exec(manage)?.[1];
  for (const file of named ? [`${named.replace(/\./g, "/")}.py`, `${named.replace(/\./g, "/")}/__init__.py`] : []) {
    if (existsSync(path.join(root, file))) return file;
  }
  for (const dir of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (dir.isDirectory() && existsSync(path.join(root, dir.name, "settings.py"))) return path.join(dir.name, "settings.py");
  }
  return "settings.py";
}
